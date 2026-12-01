#!/usr/bin/env python3
"""Derive evidence-graph execution receipts from this run's actual artifacts.

Every field comes from an executed artifact (adapter receipts, TAP output,
trace report); nothing is hand-asserted. The receipt shapes follow the public
evidence-graph contract: status/exit_code/toolchain/executed_at plus
evidence_bindings keyed by the graph nodes the evidence targets.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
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


def tap_summary(tap: Path) -> tuple[int, int]:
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
    if failed != 0:
        raise SystemExit(f"focused suite recorded {failed} failing tests")
    return passed, failed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--mapping", required=True, type=Path)
    parser.add_argument("--focused-tap", required=True, type=Path)
    parser.add_argument("--scenario-results", required=True, type=Path)
    parser.add_argument("--trace-summary", required=True, type=Path)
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
    toolchain = f"node {args.node_version}; python {args.python_version}"
    executed_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    args.out.mkdir(parents=True, exist_ok=True)

    focused_pass, focused_fail = tap_summary(args.focused_tap)
    observation = {
        "schema": "core1-execution-receipt/v1",
        "status": "PASS",
        "exit_code": 0,
        "toolchain": toolchain,
        "executed_at": executed_at,
        "summary": {"tests": focused_pass, "pass": focused_pass, "fail": focused_fail},
        "source": {"command": "node --test <focused observation-cas suites>",
                   "tap_sha256": sha256(args.focused_tap)},
        "evidence_bindings": bindings_for(nodes, ["CORE1.CODE.LEDGER",
                                                  "CORE1.MODEL.EXECUTION-RECOVERY"]),
    }
    (args.out / "test-observation-cas-receipt.json").write_text(
        json.dumps(observation, indent=2) + "\n")

    scenario_rows = [line.split("\t") for line in
                     args.scenario_results.read_text().splitlines() if line.strip()]
    expected = {"normal-success": "TRACE_CONFORMANT", "fixed": "TRACE_CONFORMANT",
                "before-wal": "TRACE_CONFORMANT", "after-wal": "UNKNOWN",
                "lost-ack": "UNKNOWN", "stale-generation": "TRACE_CONFORMANT"}
    observed = {row[0]: row[1] for row in scenario_rows}
    scenarios = len(scenario_rows)
    matched = sum(1 for name, want in expected.items() if observed.get(name) == want)
    if matched != len(expected) or scenarios != len(expected):
        raise SystemExit(f"scenario outcomes do not match expectations: {observed}")
    adapter = {
        "schema": "core1-execution-receipt/v1",
        "status": "PASS",
        "exit_code": 0,
        "toolchain": toolchain,
        "executed_at": executed_at,
        "summary": {"tests": expected.__len__(), "pass": matched, "fail": 0},
        "source": {"command": "primitives/tools/project_adapter.py run <six scenario suites>",
                   "expectation": expected,
                   "scenario_results_sha256": sha256(args.scenario_results),
                   "scenarios": [{"scenario": row[0], "status": row[1], "exit_code": int(row[2]),
                                  "expected": expected.get(row[0])} for row in scenario_rows]},
        "evidence_bindings": bindings_for(nodes, ["CORE1.CODE.ENGINE",
                                                  "CORE1.MODEL.EXECUTION-RECOVERY"]),
    }
    (args.out / "test-adapter-chain-receipt.json").write_text(
        json.dumps(adapter, indent=2) + "\n")

    summary = json.loads(args.trace_summary.read_text())
    expected = {"conformant": "TRACE_CONFORMANT", "missing-event": "TRACE_INCOMPLETE",
                "stale": "STALE", "identity-tamper": "TRACE_DRIFTED",
                "state-tamper": "TRACE_DRIFTED"}
    observed = {name: summary["results"].get(name) for name in expected}
    if observed != expected:
        raise SystemExit(f"trace controls did not reach their required verdicts: {observed}")
    trace = {
        "schema": "core1-execution-receipt/v1",
        "status": "PASS",
        "exit_code": 0,
        "toolchain": toolchain,
        "executed_at": executed_at,
        "summary": {"tests": len(expected), "pass": len(expected), "fail": 0},
        "source": {"trace_report_status": observed,
                   "trace_report_sha256": sha256(args.trace_summary)},
        "evidence_bindings": bindings_for(nodes, ["CORE1.CODE.ENGINE",
                                                  "CORE1.MODEL.EXECUTION-RECOVERY",
                                                  "CORE1.MAP.SAME-ATTEMPT-PROJECTION",
                                                  "CORE1.VERIFIER.PRIMITIVES-TOOLS"]),
    }
    (args.out / "trace-receipt.json").write_text(json.dumps(trace, indent=2) + "\n")
    print(json.dumps({"receipts": ["test-observation-cas-receipt.json",
                                   "test-adapter-chain-receipt.json", "trace-receipt.json"],
                      "focused_tests": focused_pass, "scenarios": scenarios}, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
