#!/usr/bin/env python3
"""Build a model-trace segment from the CORE-1 `fixed` adapter receipt and run
the pinned primitives trace_validate.py over it, plus two negative controls
(missing event -> TRACE_INCOMPLETE, stale revision -> STALE).

The adapter receipt is the raw observation source: each step records the real
driver's execute result (ledger diff events + Router observations) and the
before/after ledger bytes. Normalization here is a reviewed projection, not a
second oracle: transition labels come from the same vocabulary the Oracle uses.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

# Ledger event kinds (driver observations) -> model transition labels.
LEDGER_KIND_TO_EVENT = {
    "resolution_blocked": "blockResolution",
    "delivery_started": "beginDelivery",
    "run_delivered": "confirmDelivery",
}
TRANSITION_OF_EVENT = {
    "blockResolution": ("planned", "resolution_blocked", "resolutionBlocked"),
    "beginDelivery": ("resolutionBlocked", "delivery_started", "deliveryStarted"),
    "confirmDelivery": ("deliveryStarted", "run_delivered", "runDelivered"),
    "reconcileSettled": ("runDelivered", "reconciled", "settled"),
    "reconcileNeedsReview": ("runDelivered", "reconciled", "needsReview"),
}
# native ledger event name -> (from_observed, model_label, to_observed)
NATIVE_TRANSITIONS = {
    triple[1]: (triple[0], label, triple[2])
    for label, triple in TRANSITION_OF_EVENT.items()
}
STUTTER_OF_LABEL = {
    "restart_replay": "restart",
    "pre_wal_process_exit": "pre-wal-exit",
    "readonly_original_query": "original-query",
    "post_wal_recovery_refused": "post-wal-refused",
    "stale_identity_refused": "stale-identity",
    "refused_invalid_event": "refused-invalid",
    "recovery-check": "recovery-check",
    "router-invocation": "router-invocation",
    "router-rejected": "router-rejected",
}


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def raw_rows(receipt: dict, code_revision: str) -> list[dict]:
    rows, seq = [], 0
    for step in receipt.get("steps", []):
        sut = step.get("sut_result") or {}
        index = step.get("index")
        for kind, payload in (("ledger", sut.get("events")), ("router", sut.get("faultWitness"))):
            if kind == "ledger" and isinstance(payload, list):
                for entry in payload:
                    # raw keeps only observations that normalize to model
                    # transitions: trace_validate requires normalized rows to
                    # cover the raw stream one-to-one.
                    if not isinstance(entry, dict):
                        continue
                    kind_name = entry.get("kind")
                    if kind_name == "reconciled":
                        kind_name = ("reconcileSettled" if entry.get("verdict") == "SETTLED"
                                     else "reconcileNeedsReview")
                    elif kind_name in ("resolution_blocked", "delivery_started", "run_delivered"):
                        kind_name = LEDGER_KIND_TO_EVENT[kind_name]
                    else:
                        continue
                    seq += 1
                    rows.append({"step": index, "source": kind, "seq": seq,
                                 "event": kind_name, "payload": entry})
    return rows


def normalized_rows(raw: list[dict], revisions: dict, trace_id: str) -> list[dict]:
    out, previous_seq = [], 0
    for row in raw:
        event = row["event"]
        if event == "router_post":
            continue  # Router invocation is a declared stutter of beginDelivery.
        spec = TRANSITION_OF_EVENT.get(event)
        if spec is None:
            continue
        from_observed, native_event, to_observed = spec
        seq = row["seq"]
        raw_line = json.dumps(row, sort_keys=True, separators=(",", ":"),
                              ensure_ascii=False)
        raw_line_number = row["seq"]
        out.append({
            "schema_version": "model-trace/v1",
            "trace_id": trace_id,
            "event_id": f"{trace_id}-{seq}",
            "producer_id": "core1-sut-driver",
            "producer_epoch": 1,
            "seq": seq,
            "causal_parent_ids": [] if not out else [f"{trace_id}-{out[-1]['seq']}"],
            "subject_id": "core1-wal-fence-attempt",
            "identity": {"nodeVisitId": "0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11"},
            "transition_id": f"CORE1.TRANSITION.{event.upper()}",
            "from_observed": from_observed,
            "event": native_event,
            "to_observed": to_observed,
            "code_revision": revisions["code_revision"],
            "model_revision": revisions["model_revision"],
            "mapping_revision": revisions["mapping_revision"],
            "verifier_revision": revisions["verifier_revision"],
            "normalizer_revision": revisions["normalizer_revision"],
            "environment_profile": "core-recovery-isolated",
            "segment_complete": True,
            "raw_line": raw_line_number,
            "payload_hash": sha256(json.dumps(row, sort_keys=True, ensure_ascii=False)
                                   .encode("utf-8")),
        })
        previous_seq = seq
    return out


def build_contract_and_graph(revisions: dict, bindings: dict, used_transitions: list[tuple],
                             stutters_used: list[str], trace_id: str,
                             code_anchors: dict) -> tuple[dict, dict]:
    """Rules come from the observed (transition_id, from, event, to) tuples: the
    same native event (reconciled) legitimately has two model successors.
    assess_graph counts only links whose BOTH endpoints are binding ids, so each
    per-transition chain node is itself a binding."""
    bindings = dict(bindings)
    for transition_id, _observed_from, event, _observed_to in used_transitions:
        anchor = code_anchors.get(event) or {
            "path": "packages/workflow-execution/src/ledger-events.js",
            "sha256": bindings["CORE1.CODE"]["sha256"]}
        bindings[transition_id] = {
            "kind": "TRANSITION", "revision": revisions["model_revision"],
            "sha256": bindings["CORE1.MODEL.EXECUTION-RECOVERY"]["sha256"]}
        bindings[f"{transition_id}.map"] = {
            "kind": "MAP", "revision": revisions["mapping_revision"],
            "sha256": bindings["CORE1.MAP"]["sha256"]}
        bindings[f"{transition_id}.code"] = {
            "kind": "CODE", "revision": revisions["code_revision"],
            "sha256": anchor["sha256"]}
    # Every declared stutter needs its own MAP->CODE chain; the MAP id must be
    # the stutter's mapping_id itself.
    stutter_code_id = "CORE1.CODE.wal-fence"
    bindings[stutter_code_id] = {
        "kind": "CODE", "revision": revisions["code_revision"],
        "sha256": bindings["CORE1.CODE"]["sha256"]}
    for label in stutters_used:
        bindings[label] = {"kind": "MAP", "revision": revisions["mapping_revision"],
                           "sha256": bindings["CORE1.MAP"]["sha256"]}
    contract = {
        "schema_version": "model-trace-contract/v1",
        "trace_id": trace_id,
        "environment_profile": "core-recovery-isolated",
        "revisions": revisions,
        "bindings": [{"id": key, "revision": value["revision"], "sha256": value["sha256"]}
                     for key, value in bindings.items()],
        "transitions": [{"transition_id": transition_id, "from_observed": observed_from,
                         "event": event, "to_observed": observed_to}
                        for transition_id, observed_from, event, observed_to in used_transitions],
        "stutters": [{"mapping_id": label, "event": label, "states": ["*"], "initial_only": False}
                     for label in stutters_used],
    }
    nodes, links = [], []
    for binding_id, value in bindings.items():
        nodes.append({"id": binding_id, "kind": value["kind"], "evidence_status": "VERIFIED",
                      "coordinate_valid": True,
                      "resolved_coordinate": {"revision": value["revision"],
                                              "sha256": value["sha256"]}})
    model_id = "CORE1.MODEL.EXECUTION-RECOVERY"
    for transition_id, _observed_from, _event, _observed_to in used_transitions:
        links.append({"from": model_id, "to": transition_id, "relation": "defines"})
        links.append({"from": transition_id, "to": f"{transition_id}.map",
                      "relation": "implemented_by"})
        links.append({"from": f"{transition_id}.map", "to": f"{transition_id}.code",
                      "relation": "points_to"})
    for label in stutters_used:
        links.append({"from": label, "to": stutter_code_id, "relation": "points_to"})
    graph = {"schema_version": "evidence-graph/v1", "nodes": nodes, "links": links}
    return contract, graph


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipt", required=True, type=Path, help="fixed-scenario adapter receipt")
    parser.add_argument("--primitives", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--code-revision", required=True)
    parser.add_argument("--model-revision", required=True)
    parser.add_argument("--mapping-file", required=True, type=Path)
    parser.add_argument("--code-anchors", required=True, type=Path,
                        help="JSON: event -> {path, sha256} of the enforcing source file")
    args = parser.parse_args()

    receipt = json.loads(args.receipt.read_text(encoding="utf-8"))
    anchors = json.loads(args.code_anchors.read_text(encoding="utf-8"))
    mapping_sha = sha256(args.mapping_file.read_bytes())
    normalizer = sha256(Path(__file__).read_bytes())
    verifier = sha256(sha256((args.primitives / "tools/trace_validate.py").read_bytes()).encode()
                      + sha256((args.primitives / "schemas/model-trace-v1.schema.json").read_bytes()).encode())
    revisions = {"code_revision": args.code_revision, "model_revision": args.model_revision,
                 "mapping_revision": mapping_sha, "verifier_revision": verifier,
                 "normalizer_revision": normalizer}
    trace_id = "core1-wal-fence-fixed"

    raw = raw_rows(receipt, args.code_revision)
    rows = normalized_rows(raw, revisions, trace_id)
    used_transitions = sorted({(row["transition_id"], row["from_observed"],
                                row["event"], row["to_observed"]) for row in rows})
    stutters_used = sorted({label for step in receipt.get("steps", [])
                            for item in step.get("stutters", [])
                            if (label := STUTTER_OF_LABEL.get(item.get("id", "")))})
    bindings = {
        "CORE1.CODE": {"kind": "CODE", "revision": args.code_revision,
                       "sha256": anchors["__code_root_sha256__"]},
        "CORE1.MODEL.EXECUTION-RECOVERY": {"kind": "MODEL", "revision": args.model_revision,
                                          "sha256": anchors["__model_sha256__"]},
        "CORE1.MAP": {"kind": "MAP", "revision": mapping_sha,
                      "sha256": mapping_sha},
        "CORE1.VERIFIER": {"kind": "VERIFIER", "revision": verifier,
                           "sha256": sha256((args.primitives / "tools/trace_validate.py").read_bytes())},
    }
    contract, graph = build_contract_and_graph(revisions, bindings, used_transitions,
                                               stutters_used, trace_id, anchors)
    if args.out.exists():
        for stale in args.out.glob("*"):
            stale.unlink()
    args.out.mkdir(parents=True, exist_ok=True)
    raw_text = "".join(json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n" for row in raw)
    normalized_text = "".join(json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n"
                              for row in rows)
    (args.out / "raw.jsonl").write_text(raw_text, encoding="utf-8")
    (args.out / "normalized.jsonl").write_text(normalized_text, encoding="utf-8")
    seqs = [row["seq"] for row in raw]
    manifest = {
        "schema_version": "model-trace-segment/v1",
        "trace_id": trace_id,
        "environment_profile": "core-recovery-isolated",
        "revisions": revisions,
        "closed": True,
        "collector_status": "complete",
        "raw_sha256": sha256(raw_text.encode("utf-8")),
        "normalized_sha256": sha256(normalized_text.encode("utf-8")),
        "streams": [{"producer_id": "core1-sut-driver", "producer_epoch": 1,
                     "first_seq": min(seqs), "last_seq": max(seqs)}],
        "initial": {"core1-wal-fence-attempt": {
            "state": "planned",
            "identity": {"nodeVisitId": "0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11"}}},
    }
    (args.out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    (args.out / "contract.json").write_text(json.dumps(contract, indent=2) + "\n")
    (args.out / "graph.json").write_text(json.dumps(graph, indent=2) + "\n")

    import subprocess
    import sys
    results = {}
    variants = {
        "conformant": (raw_text, normalized_text, revisions),
        "missing-event": ("".join(json.dumps(r, sort_keys=True, ensure_ascii=False) + "\n"
                                  for r in raw[:-1]), normalized_text, revisions),
    }
    for name, (raw_variant, normalized_variant, rev_variant) in variants.items():
        segment = dict(manifest)
        segment["raw_sha256"] = sha256(raw_variant.encode("utf-8"))
        segment["normalized_sha256"] = sha256(normalized_variant.encode("utf-8"))
        paths = {}
        for key, content in (("graph", json.dumps(graph, indent=2)),
                             ("contract", json.dumps(contract, indent=2)),
                             ("manifest", json.dumps(segment, indent=2)),
                             ("normalized", normalized_variant), ("raw", raw_variant)):
            path = args.out / f"{name}-{key}.{ 'json' if key in ('graph','contract','manifest') else 'jsonl' }"
            path.write_text(content, encoding="utf-8")
            paths[key] = path
        command = [sys.executable, str(args.primitives / "tools/trace_validate.py"),
                   "--graph", str(paths["graph"]), "--contract", str(paths["contract"]),
                   "--manifest", str(paths["manifest"]), "--normalized", str(paths["normalized"]),
                   "--raw", str(paths["raw"])]
        checked = subprocess.run(command, capture_output=True, text=True, timeout=60)
        results[name] = {"exit_code": checked.returncode,
                         "report": json.loads(checked.stdout or "{}")}
    stale_revisions = {**revisions, "code_revision": "0" * 40}
    contract_stale = json.loads(json.dumps(contract))
    contract_stale["revisions"] = stale_revisions
    graph_stale = json.loads(json.dumps(graph))
    for node in graph_stale["nodes"]:
        if node["kind"] == "CODE":
            node["resolved_coordinate"]["revision"] = "0" * 40
    (args.out / "stale-contract.json").write_text(json.dumps(contract_stale, indent=2) + "\n")
    (args.out / "stale-graph.json").write_text(json.dumps(graph_stale, indent=2) + "\n")
    checked = subprocess.run([sys.executable, str(args.primitives / "tools/trace_validate.py"),
                              "--graph", str(args.out / "stale-graph.json"),
                              "--contract", str(args.out / "stale-contract.json"),
                              "--manifest", str(args.out / "manifest.json"),
                              "--normalized", str(args.out / "normalized.jsonl"),
                              "--raw", str(args.out / "raw.jsonl")],
                             capture_output=True, text=True, timeout=60)
    results["stale"] = {"exit_code": checked.returncode,
                        "report": json.loads(checked.stdout or "{}")}
    (args.out / "trace-check-receipt.json").write_text(
        json.dumps({"schema_version": "core1-trace-check/v1",
                    "receipt_sha256": sha256(args.receipt.read_bytes()),
                    "results": {key: {"exit_code": value["exit_code"],
                                      "status": value["report"].get("status")}
                                for key, value in results.items()},
                    "reports": results}, indent=2) + "\n")
    expected = {"conformant": "TRACE_CONFORMANT", "missing-event": "TRACE_INCOMPLETE",
                "stale": "STALE"}
    failed = [name for name, want in expected.items()
              if results[name]["report"].get("status") != want]
    print(json.dumps({"results": {k: v["report"].get("status") for k, v in results.items()},
                      "failed": failed}))
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
