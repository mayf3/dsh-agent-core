#!/usr/bin/env python3
"""Emit assumption-probe contexts for CORE-1, in the shape the evidence graph
consumes: versions and evidence_bindings keyed by the graph nodes the probes
are linked to. Derived only from files at the evaluated revision and the
pinned primitives checkout.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

PROFILE = Path("packages/workflow-execution/test-support/recovery-assumption-probes.json")
PROBE_SCRIPT = Path("packages/workflow-execution/test-support/recovery-assumption-probe.mjs")
S2 = Path("docs/specs/AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2.md")
PILOT = Path("docs/reports/MODEL_CENTERED_PILOT_WORKFLOW_RECOVERY_V1.md")
LEDGER = Path("packages/workflow-execution/src/ledger.js")
PROBES_JSON = PROFILE
MAPPING_ANCHOR = Path("evidence/core1-wal-fence/core1-mapping-revision.json")
PIN_FILE = Path("evidence/core1-wal-fence/primitives-pin.json")
TTL_SECONDS = 900  # one chain run; receipts are re-evaluated inside this window


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--primitives", required=True, type=Path)
    parser.add_argument("--root", required=True, type=Path,
                        help="Core tree under test (scratch archive of the evaluated commit)")
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--graph-out", required=True, type=Path)
    parser.add_argument("--scope", required=True, type=Path)
    parser.add_argument("--head", required=True)
    args = parser.parse_args()
    root = args.root

    profile = json.loads((root / PROFILE).read_text(encoding="utf-8"))
    scope = json.loads(args.scope.read_text(encoding="utf-8"))
    pin = json.loads((root / PIN_FILE).read_text())["primitives_commit"]
    mapping_sha = sha256(root / MAPPING_ANCHOR)
    verifier = sha256(args.primitives / "tools/assumption_freshness.py")
    versions = {"spec": args.head, "model": pin, "code": args.head,
                "mapping": mapping_sha, "verifier": verifier,
                "probe": sha256(root / PROBE_SCRIPT)}
    scope_hash = hashlib.sha256(json.dumps(scope, sort_keys=True, separators=(",", ":"),
                                           ensure_ascii=False).encode()).hexdigest()
    source_bindings = {
        "CORE1.SPEC.PPR2": {"revision": args.head, "sha256": sha256(root / S2)},
        "CORE1.MODEL.EXECUTION-RECOVERY": {"revision": pin, "sha256": sha256(root / PILOT)},
        "CORE1.CODE.LEDGER": {"revision": args.head, "sha256": sha256(root / LEDGER)},
        # The MAP node's coordinate file is primitives-pin.json; its revision
        # is the stable mapping anchor digest.
        "CORE1.MAP.SAME-ATTEMPT-PROJECTION": {"revision": mapping_sha,
                                              "sha256": sha256(root / PIN_FILE)},
        "CORE1.VERIFIER.ASSUMPTION-FRESHNESS": {"revision": verifier,
                                                "sha256": sha256(root / PIN_FILE)},
    }
    kind_of_assumption = {"CORE.ASM.RESTART-WAL": "ledger",
                          "CORE.ASM.RECOVERY-RUNTIME": "runtime",
                          "CORE.ASM.ROUTER-READBACK": "router"}
    graph_suffix = {"CORE.ASM.RESTART-WAL": "restart-wal",
                    "CORE.ASM.RECOVERY-RUNTIME": "recovery-runtime",
                    "CORE.ASM.ROUTER-READBACK": "router-readback"}
    # The graph consumes the CORE1.* namespace; the probe profile keeps the
    # legacy CORE.ASM.* ids. Contexts (and hence receipts) use the graph ids so
    # the directed ASSUMPTION.current_probe_id link can resolve.
    graph_assumption = {key: f"CORE1.ASM.{key.split('.')[-1]}"
                        for key in kind_of_assumption}
    args.out.mkdir(parents=True, exist_ok=True)
    args.graph_out.mkdir(parents=True, exist_ok=True)
    written = []
    for probe in profile["probes"]:
        assumption = probe["assumption_id"]
        kind = kind_of_assumption[assumption]
        context = {
            "schema_version": "assumption-probe-context/v1",
            "assumption_id": graph_assumption[assumption],
            "proposition": probe["proposition"],
            "owner": probe.get("owner", "dsh-agent-core workflow-execution owners"),
            "probe_id": probe["probe_id"],
            "versions": versions,
            "ttl_seconds": TTL_SECONDS,
            "environment_scope_hash": scope_hash,
            "failure_behavior": probe["failure_behavior"],
            "blind_spots": probe["blind_spots"],
            "evidence_bindings": {graph_assumption[assumption]:
                                  {"revision": args.head, "sha256": sha256(PROBES_JSON)},
                                  **source_bindings},
        }
        target = args.out / f"context-{kind}.json"
        target.write_text(json.dumps(context, ensure_ascii=False, indent=2) + "\n",
                          encoding="utf-8")
        graph_target = args.graph_out / f"graph-context-{graph_suffix[assumption]}.json"
        graph_target.write_text(json.dumps(context, ensure_ascii=False, indent=2) + "\n",
                                encoding="utf-8")
        written.append(target.name)
    print(json.dumps({"contexts": written, "scope_hash": scope_hash,
                      "mapping_revision": mapping_sha, "verifier": verifier}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
