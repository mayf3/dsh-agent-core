#!/usr/bin/env python3
"""Emit a project-adapter-suite/v1 JSON for one CORE-1 scenario.

Scenario plans, stutters and versions mirror the reviewed Batch 4 pilot
(primitives docs/evidence-graph-fixtures/core/batch4_mutations + tools/
check_core_project_adapter.py SCENARIOS/STUTTERS) with two additions:
a plain success path (planned -> delivery_started -> run_delivered) and the
recovery-check / router-invocation stutters the real engine exhibits.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

SCENARIOS = {
    "normal-success": ["beginDelivery", "confirmDelivery"],
    "fixed": ["blockResolution", "recoverBlocked", "recoverAfterStart", "queryOriginal",
              "reconcileSettled", "restart"],
    "before-wal": ["blockResolution", "sigkillBeforeWal", "restart", "recoverBlocked"],
    "after-wal": ["blockResolution", "sigkillAfterWal", "restart", "recoverAfterStart",
                  "queryOriginal", "reconcileAfterStart"],
    "lost-ack": ["blockResolution", "sigkillAckLost", "restart", "recoverAfterStart",
                 "queryOriginal", "reconcileAfterStart"],
    "stale-generation": ["staleGeneration", "recoverAfterStart"],
}
STUTTERS = {
    "restart_replay": "Read the same persisted attempt in a fresh reader without writing or dispatching.",
    "readonly_original_query": "Query the original Router key without changing its ledger projection.",
    "refused_invalid_event": "A forbidden native command changed neither the projected attempt nor external effects.",
    "pre_wal_process_exit": "The process exited before the durable fence, leaving the same blocked attempt.",
    "stale_identity_refused": "The displaced identity failed the CAS and retained the current generation.",
    "post_wal_recovery_refused": "The durable fence prevents reopening delivery, including after a confirmed admission.",
    "recovery_observation_metadata": "Recovery audit and readback metadata preserve identity, phase and fence.",
    "router_transport_observation": "First original-key loopback POST observes the fence recorded by a separate ledger event.",
}


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scenario", required=True, choices=sorted(SCENARIOS))
    parser.add_argument("--primitives", required=True, type=Path)
    parser.add_argument("--core", required=True, type=Path, help="Scratch Core tree under test")
    parser.add_argument("--head", required=True, help="Core revision under test (40-hex)")
    parser.add_argument("--mapping-file", required=True, type=Path)
    parser.add_argument("--table", required=True, type=Path)
    parser.add_argument("--mutation", type=Path, help="Applied mutation patch (binds its digest)")
    parser.add_argument("--evidence", type=Path, help="Optional evidence gate reports JSON")
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()

    mapping_sha = sha256(args.mapping_file)
    versions = {
        "adapter_version": sha256(args.primitives / "tools/core_recovery_adapter.py"),
        "mapping_version": mapping_sha,
        "oracle_version": sha256(args.primitives / "tools/execution_recovery_oracle.py"),
        "sut_revision": args.head,
    }
    if args.mutation is not None:
        versions["sut_mutation_sha256"] = sha256(args.mutation)
    evidence = None
    if args.evidence is not None:
        evidence = json.loads(args.evidence.read_text(encoding="utf-8"))
    oracle_cwd = args.core.parent / "core1-oracle-cwd"
    oracle_cwd.mkdir(parents=True, exist_ok=True)
    suite = {
        "schema_version": "project-adapter-suite/v1",
        "sut_argv": [sys_executable(), str(args.primitives / "tools/core_recovery_adapter.py"),
                     "--core", str(args.core)],
        "oracle_argv": [sys_executable(),
                        str(args.primitives / "tools/execution_recovery_oracle.py"),
                        "--table", str(args.table)],
        "seed": 0,
        "environment_profile": {"id": "core-generation-two" if args.scenario == "stale-generation"
                                else "core-recovery",
                                "scope": "isolated-scratch-Core-Node",
                                "core_source": args.head},
        "commands": [{"kind": kind} for kind in SCENARIOS[args.scenario]],
        "mapping_id": "CORE.MAP.SAME-ATTEMPT-PROJECTION",
        "observation_id": "CORE.OBS.ROUTER-ORIGINAL",
        "versions": versions,
        "stutters": STUTTERS,
        "test_context": {"scenario": args.scenario},
        "timeout": 240,
        "sut_cwd": str(args.core),
        "oracle_cwd": str(oracle_cwd),
    }
    if evidence is not None:
        suite["evidence"] = evidence
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(suite, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"suite": str(args.out), "scenario": args.scenario,
                      "commands": suite["commands"], "versions": versions}))
    return 0


def sys_executable() -> str:
    import sys
    return sys.executable


if __name__ == "__main__":
    raise SystemExit(main())
