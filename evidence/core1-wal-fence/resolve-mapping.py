#!/usr/bin/env python3
"""Resolve PIN_AT_RUN pins in a scratch copy of the mapping annotations.

Revision rules: MODEL/THM/LEAN bind the primitives pin; the trace verifier
binds the pinned trace_validate+schema double hash; the assumption verifier
binds the pinned freshness tool; MAP nodes bind the stable mapping-revision
anchor; everything else binds the evaluated commit. Evidence bindings inherit
their target node's rule, so the graph can re-verify every declared edge.
"""
import hashlib
import json
import re
import sys
from pathlib import Path

DIRECTIVE = re.compile(r"<!--\s*@evidence-(node|link)\s+(.+?)\s*-->")


def digest(path: Path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None


def main() -> int:
    root = Path(sys.argv[1])
    head = sys.argv[2]
    primitives = Path(sys.argv[3])
    meta = root / "evidence/core1-wal-fence"
    pin = json.loads((meta / "primitives-pin.json").read_text())["primitives_commit"]
    mapping_revision = digest(meta / "core1-mapping-revision.json")
    verifier_trace = hashlib.sha256(
        (digest(primitives / "tools/trace_validate.py")
         + digest(primitives / "schemas/model-trace-v1.schema.json")).encode("ascii")).hexdigest()
    verifier_fresh = digest(primitives / "tools/assumption_freshness.py")
    rules = {}

    def revision_for(identifier: str) -> str:
        return rules.get(identifier, head)

    rules.update({
        "CORE1.MODEL.EXECUTION-RECOVERY": pin,
        "CORE1.THEMES.EXECUTION-RECOVERY": pin,
        "CORE1.LEAN.DECISION-TABLE": pin,
        "CORE1.VERIFIER.PRIMITIVES-TOOLS": verifier_trace,
        "CORE1.VERIFIER.ASSUMPTION-FRESHNESS": verifier_fresh,
        "CORE1.MAP.SAME-ATTEMPT-PROJECTION": mapping_revision,
    })
    path = meta / "CORE1-MAPPING.md"
    text = path.read_text(encoding="utf-8")
    nodes = {}
    for match in DIRECTIVE.finditer(text):
        if match.group(1) == "node":
            payload = json.loads(match.group(2))
            nodes[payload["id"]] = payload
    for identifier in nodes:
        if identifier.startswith(("CORE1.TRANSITION.", "CORE1.MAP.TRANSITION.",
                                  "CORE1.CODE.TRANSITION.")):
            rules.setdefault(identifier, mapping_revision if ".MAP." in identifier else head)
    for identifier in nodes:
        if identifier.startswith("CORE1.MAP.TRANSITION."):
            rules[identifier] = mapping_revision

    def resolve(payload):
        payload = json.loads(json.dumps(payload))
        coordinate = payload.get("coordinate") or {}
        target = coordinate.get("path")
        if target:
            if coordinate.get("sha256") == "PIN_AT_RUN":
                resolved = digest(root / target)
                if resolved:
                    coordinate["sha256"] = resolved
            if coordinate.get("revision") == "PIN_AT_RUN":
                coordinate["revision"] = revision_for(payload["id"])
        payload["coordinate"] = coordinate
        if isinstance(payload.get("bindings"), dict):
            for neighbour, binding in payload["bindings"].items():
                neighbour_path = (nodes.get(neighbour, {}).get("coordinate") or {}).get("path")
                if neighbour_path and binding.get("sha256") == "PIN_AT_RUN":
                    resolved = digest(root / neighbour_path)
                    if resolved:
                        binding["sha256"] = resolved
                if binding.get("revision") == "PIN_AT_RUN":
                    binding["revision"] = revision_for(neighbour)
        source = payload.get("test_source")
        if isinstance(source, dict) and source.get("sha256") == "PIN_AT_RUN":
            resolved = digest(root / source["path"])
            if resolved:
                source["sha256"] = resolved
        for field in ("environment_scope_hash", "expected_environment_scope_hash"):
            if payload.get(field) == "PIN_AT_RUN":
                scope = json.loads((meta / "probe-scope.json").read_text())
                payload[field] = hashlib.sha256(json.dumps(
                    scope, sort_keys=True, separators=(",", ":"),
                    ensure_ascii=False).encode()).hexdigest()
        if payload.get("probe_context") == "PIN_AT_RUN":
            kind = payload["id"].rsplit("-", 1)[-1].lower()
            context_path = root / f"evidence/core1-wal-fence/receipts/graph-context-{kind}.json"
            if context_path.is_file():
                payload["probe_context"] = json.loads(context_path.read_text())
                receipt_path = root / payload["coordinate"]["path"]
                if receipt_path.is_file():
                    receipt = json.loads(receipt_path.read_text())
                    for field in ("executed_at", "expires_at", "ttl_seconds",
                                  "environment_scope_hash"):
                        if field in receipt:
                            payload[field] = receipt[field]
        return payload

    def rewrite(match):
        if match.group(1) != "node":
            return match.group(0)
        return f"<!-- @evidence-node {json.dumps(resolve(json.loads(match.group(2))), ensure_ascii=False)} -->"

    path.write_text(DIRECTIVE.sub(rewrite, text), encoding="utf-8")
    print("mapping pins resolved at", head[:12])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
