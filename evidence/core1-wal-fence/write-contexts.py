#!/usr/bin/env python3
"""Emit assumption-probe-context/v1 documents for the CORE-1 recovery probes.

The probe definitions are consumer-owned (packages/workflow-execution/
test-support/recovery-assumption-probes.json); this script only derives the
versioned contexts that tools/assumption_freshness.py (pinned primitives)
executes and audits. Run from the Core repository root:

    python3 evidence/core1-wal-fence/write-contexts.py \
      --primitives /path/to/primitives@pin --out /tmp/core1-contexts \
      --scope evidence/core1-wal-fence/probe-scope.json
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

PROFILE = Path("packages/workflow-execution/test-support/recovery-assumption-probes.json")
PROBE_SCRIPT = Path("packages/workflow-execution/test-support/recovery-assumption-probe.mjs")


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--primitives", required=True, type=Path,
                        help="Pinned primitives checkout (generic verifier lives there)")
    parser.add_argument("--out", required=True, type=Path, help="Context output directory")
    parser.add_argument("--scope", required=True, type=Path, help="Environment scope JSON")
    args = parser.parse_args()

    profile = json.loads(PROFILE.read_text(encoding="utf-8"))
    scope = json.loads(args.scope.read_text(encoding="utf-8"))
    spec = Path("docs/specs/AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2.md")
    mapping = Path("evidence/core1-wal-fence/CORE1-PLAN.md")

    verifier = sha256(args.primitives / "tools/assumption_freshness.py")
    probe_digest = sha256(PROBE_SCRIPT)
    versions = {
        "spec": sha256(spec),
        "model": profile["core_revision"],
        "code": profile["core_revision"],
        "mapping": sha256(mapping),
        "verifier": verifier,
        "probe": probe_digest,
    }
    scope_hash = hashlib.sha256(json.dumps(scope, sort_keys=True, separators=(",", ":"),
                                           ensure_ascii=False).encode("utf-8")).hexdigest()
    evidence_bindings = {
        f"CORE.CODE.{Path(entry['path']).name}": {"revision": profile["core_revision"],
                                                  "sha256": entry["sha256"]}
        for entry in profile.get("loaded_sources", [])
    }

    args.out.mkdir(parents=True, exist_ok=True)
    written = []
    for probe in profile["probes"]:
        context = {
            "schema_version": "assumption-probe-context/v1",
            "assumption_id": probe["assumption_id"],
            "proposition": probe["proposition"],
            "owner": probe.get("owner", "dsh-agent-core workflow-execution owners"),
            "probe_id": probe["probe_id"],
            "versions": versions,
            "ttl_seconds": probe["ttl_seconds"],
            "environment_scope_hash": scope_hash,
            "failure_behavior": probe["failure_behavior"],
            "blind_spots": probe["blind_spots"],
            "evidence_bindings": evidence_bindings,
        }
        target = args.out / f"context-{probe["kind"]}.json"
        target.write_text(json.dumps(context, ensure_ascii=False, indent=2) + "\n",
                          encoding="utf-8")
        written.append(target.name)
    print(json.dumps({"contexts": written, "environment_scope_hash": scope_hash,
                      "verifier_revision": verifier}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
