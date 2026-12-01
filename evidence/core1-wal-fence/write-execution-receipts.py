#!/usr/bin/env python3
"""Derive evidence-graph execution receipts from this run's actual artifacts.

Nothing here is hand-asserted: the status and exit code of every receipt come
from the command that ran (its exit code and TAP/report contents), the
execution time window comes from the run metadata written before the chain
started, and every input binding is a real file hash. A receipt that cannot be
derived as all-passing is written as FAIL with the real exit code; the graph
checker then refuses it, so a hand-written PASS cannot rescue a failed run.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from datetime import datetime, timezone
from pathlib import Path

DIRECTIVE = re.compile(r"<!--\s*@evidence-(node|link)\s+(.+?)\s*-->")


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def mapping_nodes(mapping_file: Path) -> dict[str, dict]:
    nodes = {}
    for match in DIRECTIVE.finditer(mapping_file.read_text(encoding="utf-8")):
        if match.group(1) != "node":
            continue
        payload = json.loads(match.group(2))
        nodes[payload["id"]] = payload
    return nodes


def bindings_for(nodes: dict[str, dict], ids: list[str]) -> dict[str, dict]:
    bindings = {}
    for identifier in ids:
        coordinate = nodes[identifier]["coordinate"]
        bindings[identifier] = {"revision": coordinate["revision"],
                                "sha256": coordinate["sha256"]}
    return bindings


def tap_summary(tap: Path) -> dict:
    text = tap.read_text(encoding="utf-8", errors="replace")

    def last(patterns):
        for pattern in patterns:
            matches = re.findall(pattern, text, re.M)
            if matches:
                return int(matches[-1])
        return None

    passed = last([r"^ℹ pass (\d+)$", r"^# pass (\d+)$", r"^# (\d+) passing$"])
    failed = last([r"^ℹ fail (\d+)$", r"^# fail (\d+)$"])
    if passed is None:
        raise SystemExit(f"cannot derive pass count from {tap}")
    failed = 0 if failed is None else failed
    return {"tests": passed + failed, "pass": passed, "fail": failed}


def receipt_status(ok: bool, exit_code: int) -> str:
    return "PASS" if ok and exit_code == 0 else "FAIL"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--mapping", required=True, type=Path)
    parser.add_argument("--core-root", required=True, type=Path)
    parser.add_argument("--engine-tap", required=True, type=Path)
    parser.add_argument("--engine-exit-code", required=True, type=int)
    parser.add_argument("--observation-tap", required=True, type=Path)
    parser.add_argument("--observation-exit-code", required=True, type=int)
    parser.add_argument("--observation-sources", required=True,
                        help="Comma-separated test files in the observation-cas suite")
    parser.add_argument("--scenario-results", required=True, type=Path)
    parser.add_argument("--adapter-receipts-dir", required=True, type=Path)
    parser.add_argument("--adapter-exit-code", required=True, type=int)
    parser.add_argument("--trace-summary", required=True, type=Path)
    parser.add_argument("--trace-receipt", required=True, type=Path)
    parser.add_argument("--trace-exit-code", required=True, type=int)
    parser.add_argument("--run-metadata", required=True, type=Path)
    parser.add_argument("--node-version", required=True)
    parser.add_argument("--python-version", required=True)
    args = parser.parse_args()

    nodes = mapping_nodes(args.mapping)
    # Only the binding targets must be resolved; the TEST/TRACE coordinates
    # point at the receipts this script is about to write.
    unresolved = [identifier for n in nodes.values()
                  for identifier in (n.get("bindings") or {})
                  if (nodes.get(identifier, {}).get("coordinate") or {})
                  .get("sha256") == "PIN_AT_RUN"]
    if unresolved:
        raise SystemExit(f"binding targets still unresolved: {sorted(set(unresolved))}")

    metadata = json.loads(args.run_metadata.read_text())
    tested_revision = metadata["tested_revision"]
    started_at = metadata["started_at"]
    finished_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    run_id = args.out.parent.name if args.out.name == "artifacts" else args.out.name
    toolchain = f"node {args.node_version}; python {args.python_version}"
    window = {"started_at": started_at, "finished_at": finished_at}
    common = {"schema": "core1-execution-receipt/v1", "tested_revision": tested_revision,
              "run_id": run_id, "toolchain": toolchain, "executed_at": started_at,
              "execution_window": window}
    args.out.mkdir(parents=True, exist_ok=True)

    def source(path: Path) -> dict:
        return {"path": str(path.relative_to(args.core_root)), "sha256": sha256(path)}

    engine = tap_summary(args.engine_tap)
    engine_ok = engine["fail"] == 0 and engine["pass"] > 0
    engine_test = args.core_root / "packages/workflow-execution/test/core1-engine-dispatch.test.js"
    engine_receipt = {
        **common, "status": receipt_status(engine_ok, args.engine_exit_code),
        "exit_code": args.engine_exit_code, "summary": engine,
        "test_source": source(engine_test),
        "source": {"command": "node --test packages/workflow-execution/test/core1-engine-dispatch.test.js",
                   "tap_sha256": sha256(args.engine_tap)},
        "evidence_bindings": bindings_for(nodes, ["CORE1.CODE.ENGINE",
                                                  "CORE1.MODEL.EXECUTION-RECOVERY"]),
    }
    (args.out / "test-engine-dispatch-receipt.json").write_text(
        json.dumps(engine_receipt, indent=2) + "\n")

    observation = tap_summary(args.observation_tap)
    observation_ok = observation["fail"] == 0 and observation["pass"] > 0
    observation_sources = [args.core_root / item for item in args.observation_sources.split(",") if item]
    observation_test = args.core_root / "packages/workflow-execution/test/observation-cas/blocked-recovery-restart.test.js"
    observation_receipt = {
        **common, "status": receipt_status(observation_ok, args.observation_exit_code),
        "exit_code": args.observation_exit_code, "summary": observation,
        "test_source": source(observation_test),
        "test_sources": [source(path) for path in observation_sources],
        "source": {"command": "node --test <observation-cas suites>",
                   "tap_sha256": sha256(args.observation_tap)},
        "evidence_bindings": bindings_for(nodes, ["CORE1.CODE.LEDGER",
                                                  "CORE1.MODEL.EXECUTION-RECOVERY"]),
    }
    (args.out / "test-observation-cas-receipt.json").write_text(
        json.dumps(observation_receipt, indent=2) + "\n")

    expected_scenarios = {"normal-success": ("TRACE_CONFORMANT", 0),
                          "fixed": ("TRACE_CONFORMANT", 0),
                          "before-wal": ("TRACE_CONFORMANT", 0),
                          "after-wal": ("UNKNOWN", 1),
                          "lost-ack": ("UNKNOWN", 1),
                          "stale-generation": ("TRACE_CONFORMANT", 0)}
    scenario_rows = [line.split("\t") for line in
                     args.scenario_results.read_text().splitlines() if line.strip()]
    observed_scenarios = {row[0]: (row[1], int(row[2])) for row in scenario_rows}
    scenarios_ok = observed_scenarios == expected_scenarios
    adapter_receipts = {}
    for scenario in sorted(observed_scenarios):
        path = args.adapter_receipts_dir / f"adapter-{scenario}.json"
        if not path.is_file():
            raise SystemExit(f"missing adapter receipt for {scenario}: {path}")
        adapter_receipts[scenario] = {"file": path.name, "sha256": sha256(path)}
    adapter_receipt = {
        **common, "status": receipt_status(scenarios_ok, args.adapter_exit_code),
        "exit_code": args.adapter_exit_code,
        "summary": {"tests": len(scenario_rows), "pass": len(scenario_rows) if scenarios_ok else 0,
                    "fail": 0 if scenarios_ok else len(scenario_rows)},
        "source": {"command": "primitives/tools/project_adapter.py run <six scenario suites>",
                   "scenario_results_sha256": sha256(args.scenario_results),
                   "adapter_receipts": adapter_receipts,
                   "scenarios": [{"scenario": name, "status": status, "exit_code": code}
                                 for name, (status, code) in sorted(observed_scenarios.items())]},
        "evidence_bindings": bindings_for(nodes, ["CORE1.CODE.ENGINE",
                                                  "CORE1.MODEL.EXECUTION-RECOVERY"]),
    }
    (args.out / "test-adapter-chain-receipt.json").write_text(
        json.dumps(adapter_receipt, indent=2) + "\n")

    trace_detail = json.loads(args.trace_receipt.read_text())
    expected = trace_detail.get("expected") or {}
    observed = {name: trace_detail.get("results", {}).get(name) for name in expected}
    trace_ok = (observed == expected and not trace_detail.get("failed")
                and observed.get("conformant") == "TRACE_CONFORMANT")
    trace_receipt = {
        **common, "status": receipt_status(trace_ok, args.trace_exit_code),
        "exit_code": args.trace_exit_code,
        "summary": {"tests": len(expected),
                    "pass": sum(1 for name, want in expected.items() if observed.get(name) == want),
                    "fail": sum(1 for name, want in expected.items() if observed.get(name) != want)},
        "source": {"trace_report_status": observed,
                   "trace_report_sha256": sha256(args.trace_receipt),
                   "trace_stdout_sha256": sha256(args.trace_summary),
                   "trace_check_receipt_sha256": sha256(args.trace_receipt),
                   "collector_status": trace_detail.get("collector_status"),
                   "initial_state": trace_detail.get("initial_state"),
                   "identity": trace_detail.get("identity"),
                   "row_count": trace_detail.get("row_count")},
        "evidence_bindings": bindings_for(nodes, ["CORE1.CODE.ENGINE",
                                                  "CORE1.MODEL.EXECUTION-RECOVERY",
                                                  "CORE1.MAP.SAME-ATTEMPT-PROJECTION",
                                                  "CORE1.VERIFIER.PRIMITIVES-TOOLS"]),
    }
    (args.out / "trace-receipt.json").write_text(json.dumps(trace_receipt, indent=2) + "\n")
    print(json.dumps({"receipts": ["test-engine-dispatch-receipt.json",
                                   "test-observation-cas-receipt.json",
                                   "test-adapter-chain-receipt.json", "trace-receipt.json"],
                      "engine_tests": engine, "observation_tests": observation,
                      "scenarios_ok": scenarios_ok, "trace_ok": trace_ok,
                      "run_id": run_id, "tested_revision": tested_revision}, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
