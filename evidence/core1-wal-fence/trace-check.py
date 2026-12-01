#!/usr/bin/env python3
"""CORE-1 trace segment: contract from the pinned decision table, observations
from the adapter's independent Oracle replay of the persisted ledger, verdict by
consuming the compiled Evidence Graph.

Why the Oracle events are the observation source
------------------------------------------------
The adapter receipt records, for every command, the persisted ledger bytes and
the independent Oracle's replay of that observation (`oracle_result.events`).
Each such event carries the real `from`/`to` phase, the real `deliveryStarted`
fence bit and the real attempt identity. This checker never invents a phase or
an identity: it requires the Oracle event to agree, event for event, with the
newly appended ledger events, and it refuses to call the segment complete when
either side is missing or disagrees.

The allowed transition set is generated from the pinned Lean decision table
(all five columns, including the fence bit) - never from the rows this run
happened to produce. The phase-level rules are also handed to the pinned
`trace_validate.py`; the fence bit, which the trace row schema does not carry,
is checked here against the same table rows.

Negative controls: identity tamper, illegal state, missing raw event, stale
revision. Router/recovery metadata outside the five modeled transitions is
counted in provenance and never silently dropped.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

TABLE_EVENTS = ("blockResolution", "beginDelivery", "confirmDelivery",
                "reconcileSettled", "reconcileNeedsReview")
KEBAB = lambda event: re.sub(r"(?<!^)(?=[A-Z])", "-", event).upper()
TRANSITION_ID = lambda event: f"CORE1.TRANSITION.{KEBAB(event)}"
KIND_EVENT = {"resolution_blocked": "blockResolution",
              "delivery_started": "beginDelivery",
              "run_delivered": "confirmDelivery"}
RECONCILED_VERDICT = {"SETTLED": "reconcileSettled",
                      "NEEDS_REVIEW": "reconcileNeedsReview"}
PROVENANCE_RULE = ("Events outside the five modeled diagnostics (attempt_planned, "
                   "recovery_* metadata, router_post observations) are counted in "
                   "provenance and excluded from the segment because the reviewed "
                   "mapping classifies them as stutters of the enclosing transition.")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def load_table(path: Path):
    """Return (phase-level rules, five-column index) from the pinned table."""
    rules, index = {}, {}
    for line in path.read_text(encoding="utf-8").splitlines():
        phase, started, event, next_phase, next_started = line.split("\t")
        if started not in ("true", "false") or next_started not in ("true", "false", "-"):
            raise SystemExit(f"decision table has an invalid fence bit: {line!r}")
        if event in TABLE_EVENTS and next_phase != "-":
            rule = {"transition_id": TRANSITION_ID(event), "from_observed": phase,
                    "event": event, "to_observed": next_phase}
            rules[json.dumps(rule, sort_keys=True)] = rule
        index[(phase, started, event)] = (next_phase, next_started)
    if len(rules) < len(TABLE_EVENTS):
        raise SystemExit(f"decision table lacks a modeled transition: {len(rules)} rules")
    return (sorted(rules.values(), key=lambda r: (r["transition_id"], r["from_observed"],
                                                  r["to_observed"])), index)


def ledger_events(raw: str):
    return [json.loads(line) for line in raw.splitlines() if line.strip()]


def ledger_model_event(event: dict):
    """Model event for a persisted ledger event, or None for provenance."""
    kind = event.get("kind")
    if kind == "reconciled":
        return RECONCILED_VERDICT.get(event.get("verdict"))
    return KIND_EVENT.get(kind)


def identity_valid(value) -> bool:
    return (isinstance(value, dict) and bool(value)
            and all(isinstance(k, str) and k and isinstance(v, (str, int)) and not isinstance(v, bool)
                    for k, v in value.items()))


def observed_rows(receipt: dict, table_index: dict):
    """Build rows from the independent Oracle replay, grounded in ledger bytes.

    Returns (rows, provenance, incomplete). `incomplete` is non-empty when a
    necessary observation is missing or the two observation sources disagree;
    the caller then publishes the segment as UNKNOWN rather than complete.
    """
    rows, provenance, incomplete = [], {}, []
    previous_events = None
    identity = None
    for step in receipt.get("steps", []):
        index = step.get("index")
        sut = step.get("sut_result") or {}
        ledger_bytes = (sut.get("after") or {}).get("ledgerBytes")
        if not isinstance(ledger_bytes, str):
            incomplete.append({"step": index, "reason": "adapter receipt lacks persisted ledger bytes"})
            continue
        # Router observations are appended by the pinned adapter to the same
        # execute-event list, not to the ledger; count them in provenance
        # instead of pretending the ledger projection contains them.
        for observed_event in (sut.get("events") or []):
            if isinstance(observed_event, dict) and observed_event.get("kind") == "router_post":
                provenance["router_post"] = provenance.get("router_post", 0) + 1
        events = ledger_events(ledger_bytes)
        if previous_events is not None and (len(events) < len(previous_events)
                                            or events[:len(previous_events)] != previous_events):
            incomplete.append({"step": index, "reason": "ledger bytes are not an append-only extension"})
        appended = events[len(previous_events) if previous_events is not None else 0:]
        previous_events = events

        modeled = []
        for event in appended:
            model_event = ledger_model_event(event)
            if model_event is None:
                kind = event.get("kind", "unknown")
                if event.get("kind") == "reconciled":
                    kind = f"reconciled:{event.get('verdict')}"
                provenance[kind] = provenance.get(kind, 0) + 1
            else:
                modeled.append((model_event, event))

        oracle = step.get("oracle_result") or {}
        observed = oracle.get("events") or []
        if not isinstance(observed, list):
            incomplete.append({"step": index, "reason": "Oracle events are not a list"})
            continue
        # A stutter-only step legitimately has no accepted transition; its
        # Oracle result carries `stutter` instead of `accepted`. It still has
        # to be complete, and it must not hide a modeled ledger event (the
        # event-for-event comparison below catches that).
        if oracle.get("complete") is not True or (observed and oracle.get("accepted") is not True):
            incomplete.append({"step": index, "reason": "Oracle replay is not complete/accepted",
                               "accepted": oracle.get("accepted"), "events": len(observed)})
        if [m[0] for m in modeled] != [o.get("event") for o in observed]:
            incomplete.append({"step": index,
                               "reason": "Oracle events do not match the appended ledger events",
                               "ledger": [m[0] for m in modeled],
                               "oracle": [o.get("event") for o in observed]})
            continue

        for oracle_event, (model_event, ledger_event) in zip(observed, modeled):
            frm = oracle_event.get("from") or {}
            to = oracle_event.get("to") or {}
            frm_identity, to_identity = frm.get("identity"), to.get("identity")
            if not identity_valid(frm_identity) or frm_identity != to_identity:
                incomplete.append({"step": index, "event": model_event,
                                   "reason": "Oracle event identity is missing or changed"})
                continue
            if identity is None:
                identity = frm_identity
            elif frm_identity != identity:
                incomplete.append({"step": index, "event": model_event,
                                   "reason": "attempt identity changed across the segment"})
                continue
            frm_phase, to_phase = frm.get("phase"), to.get("phase")
            frm_started, to_started = frm.get("deliveryStarted"), to.get("deliveryStarted")
            if (not isinstance(frm_phase, str) or not frm_phase
                    or not isinstance(to_phase, str) or not to_phase
                    or type(frm_started) is not bool or type(to_started) is not bool):
                incomplete.append({"step": index, "event": model_event,
                                   "reason": "Oracle event lacks a real phase or fence bit"})
                continue
            expected = table_index.get((frm_phase, str(frm_started).lower(), model_event))
            if expected != (to_phase, str(to_started).lower()):
                incomplete.append({"step": index, "event": model_event,
                                   "reason": "observed transition is not allowed by the five-column table",
                                   "observed": [frm_phase, frm_started, to_phase, to_started],
                                   "table": list(expected) if expected else None})
                continue
            rows.append({"seq": len(rows) + 1, "transition_id": TRANSITION_ID(model_event),
                         "from_observed": frm_phase, "event": model_event,
                         "to_observed": to_phase, "kind": ledger_event.get("kind"),
                         "step": index, "identity": frm_identity,
                         "oracle_event": oracle_event, "ledger_event": ledger_event})
    return rows, provenance, incomplete


def build_rows(raw_rows, revisions, trace_id):
    raw_lines, normalized = [], []
    for index, row in enumerate(raw_rows, 1):
        identity = row["identity"]
        subject = f"{identity['nodeVisitId']}:{identity['attemptId']}:g{identity['generation']}"
        raw_obj = {"seq": row["seq"], "step": row["step"], "event": row["event"],
                   "from": row["oracle_event"]["from"], "to": row["oracle_event"]["to"],
                   "ledger_event": row["ledger_event"],
                   "ledger_sha256": sha256_bytes(json.dumps(
                       row["ledger_event"], sort_keys=True, ensure_ascii=False).encode())}
        raw_text = json.dumps(raw_obj, sort_keys=True, ensure_ascii=False)
        raw_lines.append(raw_text)
        normalized.append({
            "schema_version": "model-trace/v1", "trace_id": trace_id,
            "event_id": f"{trace_id}-{index}", "producer_id": "core1-adapter-oracle-replay",
            "producer_epoch": 1, "seq": index,
            "causal_parent_ids": [] if index == 1 else [f"{trace_id}-{index - 1}"],
            "subject_id": subject, "identity": identity,
            "transition_id": row["transition_id"],
            "from_observed": row["from_observed"], "event": row["event"],
            "to_observed": row["to_observed"],
            "code_revision": revisions["code_revision"],
            "model_revision": revisions["model_revision"],
            "mapping_revision": revisions["mapping_revision"],
            "verifier_revision": revisions["verifier_revision"],
            "normalizer_revision": revisions["normalizer_revision"],
            "environment_profile": "core-recovery-isolated",
            "segment_complete": True, "raw_line": index,
            "payload_hash": sha256_bytes(raw_text.encode()),
        })
    return ("".join(line + "\n" for line in raw_lines),
            "".join(json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n"
                    for row in normalized), normalized)


def graph_bindings(graph: dict, revisions: dict):
    nodes = {node["id"]: node for node in graph.get("nodes", [])}
    required = ["CORE1.MODEL.EXECUTION-RECOVERY", "CORE1.CODE.ENGINE",
                "CORE1.MAP.SAME-ATTEMPT-PROJECTION", "CORE1.VERIFIER.PRIMITIVES-TOOLS"]
    for event in TABLE_EVENTS:
        required += [TRANSITION_ID(event), f"CORE1.MAP.TRANSITION.{KEBAB(event)}",
                     f"CORE1.CODE.TRANSITION.{KEBAB(event)}"]
    bindings = {}
    for identifier in required:
        node = nodes.get(identifier)
        if node is None or not node.get("coordinate_valid"):
            raise SystemExit(f"compiled graph lacks a valid node: {identifier}")
        coordinate = node.get("resolved_coordinate") or {}
        bindings[identifier] = {"revision": coordinate["revision"],
                                "sha256": coordinate["sha256"]}
    for identifier, field in (("CORE1.MODEL.EXECUTION-RECOVERY", "model_revision"),
                              ("CORE1.CODE.ENGINE", "code_revision"),
                              ("CORE1.MAP.SAME-ATTEMPT-PROJECTION", "mapping_revision"),
                              ("CORE1.VERIFIER.PRIMITIVES-TOOLS", "verifier_revision")):
        if bindings[identifier]["revision"] != revisions[field]:
            raise SystemExit(f"graph {identifier} revision does not match {field}")
    return bindings


def run_validator(primitives: Path, graph: Path, contract: Path, manifest: Path,
                  normalized: Path, raw: Path):
    checked = subprocess.run([sys.executable, str(primitives / "tools/trace_validate.py"),
                              "--graph", str(graph), "--contract", str(contract),
                              "--manifest", str(manifest), "--normalized", str(normalized),
                              "--raw", str(raw)], capture_output=True, text=True, timeout=120)
    return checked.returncode, json.loads(checked.stdout or "{}")


def tamper_identity(normalized, raw_text, index):
    rows = json.loads(json.dumps(normalized))
    raw_lines = raw_text.splitlines()
    raw_obj = json.loads(raw_lines[index])
    bad = {**rows[index]["identity"], "attemptId": "wfeat-000000000000000000000000"}
    rows[index]["identity"] = bad
    raw_obj["from"] = {**raw_obj["from"], "identity": bad}
    raw_obj["to"] = {**raw_obj["to"], "identity": bad}
    raw_lines[index] = json.dumps(raw_obj, sort_keys=True, ensure_ascii=False)
    rows[index]["payload_hash"] = sha256_bytes(raw_lines[index].encode())
    return rows, "".join(line + "\n" for line in raw_lines)


def tamper_state(normalized, raw_text, index):
    rows = json.loads(json.dumps(normalized))
    raw_lines = raw_text.splitlines()
    raw_obj = json.loads(raw_lines[index])
    rows[index]["from_observed"] = "needsReview"
    raw_obj["from"] = {**raw_obj["from"], "phase": "needsReview"}
    raw_lines[index] = json.dumps(raw_obj, sort_keys=True, ensure_ascii=False)
    rows[index]["payload_hash"] = sha256_bytes(raw_lines[index].encode())
    return rows, "".join(line + "\n" for line in raw_lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipt", required=True, type=Path)
    parser.add_argument("--primitives", required=True, type=Path)
    parser.add_argument("--graph", required=True, type=Path)
    parser.add_argument("--table", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--head", required=True)
    parser.add_argument("--primitives-pin", required=True)
    parser.add_argument("--mapping-anchor", required=True, type=Path)
    args = parser.parse_args()

    receipt_bytes = args.receipt.read_bytes()
    receipt = json.loads(receipt_bytes)
    tested = receipt.get("input", {}).get("versions", {}).get("sut_revision")
    if tested != args.head:
        raise SystemExit(f"receipt was produced by {tested}, expected {args.head}")
    rules, table_index = load_table(args.table)
    verifier = sha256_bytes((sha256_bytes((args.primitives / "tools/trace_validate.py").read_bytes())
                             + sha256_bytes((args.primitives / "schemas/model-trace-v1.schema.json").read_bytes()))
                            .encode("ascii"))
    revisions = {"code_revision": args.head, "model_revision": args.primitives_pin,
                 "mapping_revision": sha256_bytes(args.mapping_anchor.read_bytes()),
                 "verifier_revision": verifier,
                 "normalizer_revision": sha256_bytes(Path(__file__).read_bytes())}
    raw_rows, provenance, incomplete = observed_rows(receipt, table_index)
    if not raw_rows:
        raise SystemExit("no modeled ledger events found in the adapter receipt")
    identity = raw_rows[0]["identity"]
    trace_id = "core1-wal-fence-fixed"
    raw_text, normalized_text, normalized = build_rows(raw_rows, revisions, trace_id)
    graph = json.loads(args.graph.read_text())
    bindings = graph_bindings(graph, revisions)
    contract = {"schema_version": "model-trace-contract/v1", "trace_id": trace_id,
                "environment_profile": "core-recovery-isolated", "revisions": revisions,
                "bindings": [{"id": key, "revision": value["revision"],
                              "sha256": value["sha256"]}
                             for key, value in sorted(bindings.items())],
                "transitions": rules, "stutters": []}
    collector_status = "complete" if not incomplete else "unknown"
    subject = f"{identity['nodeVisitId']}:{identity['attemptId']}:g{identity['generation']}"
    manifest = {"schema_version": "model-trace-segment/v1", "trace_id": trace_id,
                "environment_profile": "core-recovery-isolated", "revisions": revisions,
                "closed": True, "collector_status": collector_status,
                "raw_sha256": sha256_bytes(raw_text.encode()),
                "normalized_sha256": sha256_bytes(normalized_text.encode()),
                "streams": [{"producer_id": "core1-adapter-oracle-replay", "producer_epoch": 1,
                             "first_seq": 1, "last_seq": len(normalized)}],
                "initial": {subject: {"state": normalized[0]["from_observed"],
                                      "identity": identity}}}
    if args.out.exists():
        for stale in args.out.glob("*"):
            stale.unlink()
    args.out.mkdir(parents=True, exist_ok=True)

    def write(name, content):
        path = args.out / name
        path.write_text(content, encoding="utf-8")
        return path

    graph_path = write("graph.json", json.dumps(graph, indent=2) + "\n")
    results = {}

    def variant(name, *, contract_obj=contract, raw=raw_text,
                normalized=normalized_text, manifest_obj=None):
        if manifest_obj is None:
            manifest_obj = json.loads(json.dumps(manifest))
            manifest_obj["raw_sha256"] = sha256_bytes(raw.encode())
            manifest_obj["normalized_sha256"] = sha256_bytes(normalized.encode())
        cpath = write(f"{name}-contract.json", json.dumps(contract_obj, indent=2) + "\n")
        mpath = write(f"{name}-manifest.json", json.dumps(manifest_obj, indent=2) + "\n")
        rpath = write(f"{name}-raw.jsonl", raw)
        npath = write(f"{name}-normalized.jsonl", normalized)
        code, report = run_validator(args.primitives, graph_path, cpath, mpath, npath, rpath)
        results[name] = {"exit_code": code, "status": report.get("status"),
                         "issues": report.get("issues"),
                         "event_count": report.get("event_count")}

    variant("conformant")
    tampered_rows, tampered_raw = tamper_identity(normalized, raw_text, 1)
    variant("identity-tamper", normalized="".join(
        json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n" for row in tampered_rows),
        raw=tampered_raw)
    tampered_rows, tampered_raw = tamper_state(normalized, raw_text, 1)
    variant("state-tamper", normalized="".join(
        json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n" for row in tampered_rows),
        raw=tampered_raw)
    variant("missing-event", raw="".join(line + "\n" for line in raw_text.splitlines()[:-1]))
    # A necessary observation that was never collected is not a pass: the
    # segment is published as collector_status=unknown and the pinned validator
    # must return UNKNOWN rather than falling back to the real rows.
    unknown_manifest = json.loads(json.dumps(manifest))
    unknown_manifest["collector_status"] = "unknown"
    variant("missing-observation", manifest_obj=unknown_manifest)
    stale_contract = json.loads(json.dumps(contract))
    stale_contract["revisions"]["code_revision"] = "0" * 40
    variant("stale", contract_obj=stale_contract)

    # The trace row schema cannot carry the fence bit, so this control proves
    # the five-column table check is live: flip one real observed bit and the
    # same observation must be refused.
    fence_receipt = json.loads(json.dumps(receipt))
    for step in fence_receipt.get("steps", []):
        events = (step.get("oracle_result") or {}).get("events") or []
        if events:
            events[0]["to"]["deliveryStarted"] = not events[0]["to"]["deliveryStarted"]
            break
    _, _, fence_incomplete = observed_rows(fence_receipt, table_index)
    results["fence-tamper"] = {"exit_code": 1 if fence_incomplete else 0,
                               "status": "TRACE_DRIFTED" if fence_incomplete else "TRACE_CONFORMANT",
                               "issues": fence_incomplete, "event_count": 0}

    expected = {"conformant": "TRACE_CONFORMANT", "identity-tamper": "TRACE_DRIFTED",
                "state-tamper": "TRACE_DRIFTED", "missing-event": "TRACE_INCOMPLETE",
                "missing-observation": "UNKNOWN", "stale": "STALE",
                "fence-tamper": "TRACE_DRIFTED"}
    failed = [name for name, want in expected.items() if results[name]["status"] != want]
    # The trace row schema has no fence-bit field; the five-column table check
    # above is the independent guard for it. A violation means the observed
    # transition is not the pinned model's transition, regardless of the
    # phase-level verdict.
    if incomplete:
        failed.append("observation-incomplete")
    summary = {"schema": "core1-trace-check/v3", "results": {k: v["status"] for k, v in results.items()},
               "expected": expected, "failed": failed, "details": results,
               "collector_status": collector_status, "incomplete": incomplete,
               "fence_bit_check": {"table_columns": ["phase", "deliveryStarted", "event",
                                                     "next_phase", "next_deliveryStarted"],
                                   "observed_events": len(normalized)},
               "initial_state": normalized[0]["from_observed"],
               "identity": identity, "row_count": len(normalized),
               "receipt_sha256": sha256_bytes(receipt_bytes),
               "graph_sha256": sha256_bytes(graph_path.read_bytes()),
               "table_sha256": sha256_bytes(args.table.read_bytes()),
               "provenance": {"excluded_events": provenance,
                              "projection_rule": PROVENANCE_RULE,
                              "observed_subject": subject}}
    (args.out / "trace-check-receipt.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps({"results": summary["results"], "expected": expected, "failed": failed,
                      "collector_status": collector_status,
                      "initial_state": summary["initial_state"]}, ensure_ascii=False))
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
