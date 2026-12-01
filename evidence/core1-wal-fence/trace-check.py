#!/usr/bin/env python3
"""CORE-1 trace segment: contract derived from the pinned decision table, rows
from the persisted ledger replay, verdict by consuming the compiled Evidence
Graph. Negative controls: identity tamper, illegal state, missing event, stale
revision.

The allowed transition set is generated from the pinned Lean decision table
(126 rows) for every phase of the five modeled events - never from the rows
this run happened to produce. Observed states come from replaying the real
persisted event stream per adapter step; identity fields come from the real
attempt record. Router posts and recovery metadata are not silently dropped:
they are counted in the provenance block with the projection rule.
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
KIND_STATE = {"resolution_blocked": "resolutionBlocked",
              "delivery_started": "deliveryStarted",
              "run_delivered": "runDelivered"}
PROVENANCE_RULE = ("Events outside the five modeled diagnostics (attempt_planned, "
                   "recovery_* metadata, router_post observations) are counted in "
                   "provenance and excluded from the segment because the reviewed "
                   "mapping classifies them as stutters of the enclosing transition.")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def load_table(path: Path):
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        phase, started, event, next_phase, next_started = line.split("\t")
        rows.append((phase, started, event, next_phase, next_started))
    if len(rows) != 126:
        raise SystemExit(f"decision table is not complete: {len(rows)} rows")
    return rows


def contract_rules(table):
    rules = {}
    for phase, _started, event, next_phase, _next_started in table:
        if event not in TABLE_EVENTS or next_phase == "-":
            continue
        rule = {"transition_id": TRANSITION_ID(event), "from_observed": phase,
                "event": event, "to_observed": next_phase}
        rules[json.dumps(rule, sort_keys=True)] = rule
    return sorted(rules.values(), key=lambda r: (r["transition_id"], r["from_observed"],
                                                 r["to_observed"]))


def ledger_events(raw: str):
    return [json.loads(line) for line in raw.splitlines() if line.strip()]


def replay_rows(receipt: dict):
    """One row per modeled ledger event, from real persisted bytes."""
    rows, provenance, seq = [], {}, 0
    state = None
    previous_count = 0
    for step in receipt.get("steps", []):
        sut = step.get("sut_result") or {}
        ledger_bytes = (sut.get("after") or {}).get("ledgerBytes")
        if not isinstance(ledger_bytes, str):
            raise SystemExit("adapter receipt lacks persisted ledger bytes")
        events = ledger_events(ledger_bytes)
        appended = events[previous_count:]
        previous_count = len(events)
        # Router observations are appended by the pinned adapter into the same
        # execute-event list; count them in provenance instead of claiming the
        # ledger projection contains them.
        for observed in (sut.get("events") or []):
            if isinstance(observed, dict) and observed.get("kind") == "router_post":
                provenance["router_post"] = provenance.get("router_post", 0) + 1
        if state is None:
            attempt = next((a for a in (((step.get("snapshot") or {}).get("concrete") or {})
                                        .get("attempts") or []) if a.get("nodeVisitId")), None)
            if attempt is None:
                raise SystemExit("adapter receipt has no real attempt to bind identity")
            state = "planned"
        for event in appended:
            kind = event.get("kind")
            if kind == "reconciled":
                model_event = ("reconcileSettled" if event.get("verdict") == "SETTLED"
                               else "reconcileNeedsReview"
                               if event.get("verdict") == "NEEDS_REVIEW" else None)
                next_state = ("settled" if model_event == "reconcileSettled"
                              else "needsReview" if model_event == "reconcileNeedsReview"
                              else None)
            else:
                model_event = KIND_EVENT.get(kind)
                next_state = KIND_STATE.get(kind)
            if model_event is None:
                provenance[kind] = provenance.get(kind, 0) + 1
                continue
            seq += 1
            rows.append({"seq": seq, "transition_id": TRANSITION_ID(model_event),
                         "from_observed": state, "event": model_event,
                         "to_observed": next_state,
                         "kind": kind, "step": step.get("index"),
                         "ledger": json.dumps(event, sort_keys=True)})
            state = next_state
    return rows, provenance


def build_rows(raw_rows, revisions, trace_id, identity):
    raw_lines, normalized = [], []
    subject = f"{identity['nodeVisitId']}:{identity['attemptId']}:g{identity['generation']}"
    for index, row in enumerate(raw_rows, 1):
        raw_text = json.dumps({"seq": row["seq"], "kind": row["kind"],
                               "step": row["step"], "ledger": row["ledger"]},
                              sort_keys=True, ensure_ascii=False)
        raw_lines.append(raw_text)
        normalized.append({
            "schema_version": "model-trace/v1", "trace_id": trace_id,
            "event_id": f"{trace_id}-{index}", "producer_id": "core1-ledger-replay",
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
    table = load_table(args.table)
    rules = contract_rules(table)
    verifier = sha256_bytes((sha256_bytes((args.primitives / "tools/trace_validate.py").read_bytes())
                             + sha256_bytes((args.primitives / "schemas/model-trace-v1.schema.json").read_bytes()))
                            .encode("ascii"))
    revisions = {"code_revision": args.head, "model_revision": args.primitives_pin,
                 "mapping_revision": sha256_bytes(args.mapping_anchor.read_bytes()),
                 "verifier_revision": verifier,
                 "normalizer_revision": sha256_bytes(Path(__file__).read_bytes())}
    raw_rows, provenance = replay_rows(receipt)
    if not raw_rows:
        raise SystemExit("no modeled ledger events found in the adapter receipt")
    identity = None
    for step in receipt.get("steps", []):
        attempts = ((step.get("snapshot") or {}).get("concrete") or {}).get("attempts") or []
        if attempts:
            identity = {"nodeVisitId": attempts[0]["nodeVisitId"],
                        "attemptId": attempts[0]["attemptId"],
                        "generation": attempts[0]["generation"]}
            break
    if identity is None:
        raise SystemExit("adapter receipt has no attempt identity")
    trace_id = "core1-wal-fence-fixed"
    raw_text, normalized_text, normalized = build_rows(raw_rows, revisions, trace_id, identity)
    graph = json.loads(args.graph.read_text())
    bindings = graph_bindings(graph, revisions)
    contract = {"schema_version": "model-trace-contract/v1", "trace_id": trace_id,
                "environment_profile": "core-recovery-isolated", "revisions": revisions,
                "bindings": [{"id": key, "revision": value["revision"],
                              "sha256": value["sha256"]}
                             for key, value in sorted(bindings.items())],
                "transitions": rules, "stutters": []}
    manifest = {"schema_version": "model-trace-segment/v1", "trace_id": trace_id,
                "environment_profile": "core-recovery-isolated", "revisions": revisions,
                "closed": True, "collector_status": "complete",
                "raw_sha256": sha256_bytes(raw_text.encode()),
                "normalized_sha256": sha256_bytes(normalized_text.encode()),
                "streams": [{"producer_id": "core1-ledger-replay", "producer_epoch": 1,
                             "first_seq": 1, "last_seq": len(normalized)}],
                "initial": {normalized[0]["subject_id"]: {
                    "state": normalized[0]["from_observed"], "identity": identity}}}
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
    tampered = json.loads(json.dumps(normalized))
    tampered[1]["identity"] = {**tampered[1]["identity"],
                               "attemptId": "wfeat-000000000000000000000000"}
    variant("identity-tamper", normalized="".join(
        json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n" for row in tampered))
    # A wrong state observation must be coherent: the raw line behind the row
    # also carries the bad observation, as a real collector error would.
    tampered_raw_lines = raw_text.splitlines()
    raw_row = json.loads(tampered_raw_lines[1])
    raw_row["observed_from"] = "needsReview"
    tampered_raw_lines[1] = json.dumps(raw_row, sort_keys=True, ensure_ascii=False)
    illegal = json.loads(json.dumps(normalized))
    illegal[1]["from_observed"] = "needsReview"
    illegal[1]["payload_hash"] = sha256_bytes(tampered_raw_lines[1].encode())
    variant("state-tamper", normalized="".join(
        json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n" for row in illegal),
        raw="".join(line + "\n" for line in tampered_raw_lines))
    variant("missing-event", raw="".join(line + "\n" for line in raw_text.splitlines()[:-1]))
    stale_contract = json.loads(json.dumps(contract))
    stale_contract["revisions"]["code_revision"] = "0" * 40
    variant("stale", contract_obj=stale_contract)

    expected = {"conformant": "TRACE_CONFORMANT", "identity-tamper": "TRACE_DRIFTED",
                "state-tamper": "TRACE_DRIFTED", "missing-event": "TRACE_INCOMPLETE",
                "stale": "STALE"}
    failed = [name for name, want in expected.items() if results[name]["status"] != want]
    summary = {"schema": "core1-trace-check/v2", "results": {k: v["status"] for k, v in results.items()},
               "expected": expected, "failed": failed, "details": results,
               "receipt_sha256": sha256_bytes(receipt_bytes),
               "graph_sha256": sha256_bytes(graph_path.read_bytes()),
               "table_sha256": sha256_bytes(args.table.read_bytes()),
               "provenance": {"excluded_events": provenance,
                              "projection_rule": PROVENANCE_RULE,
                              "observed_subject": normalized[0]["subject_id"],
                              "row_count": len(normalized)}}
    (args.out / "trace-check-receipt.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps({"results": summary["results"], "failed": failed}, ensure_ascii=False))
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
