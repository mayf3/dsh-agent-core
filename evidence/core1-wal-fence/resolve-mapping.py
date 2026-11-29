#!/usr/bin/env python3
"""Resolve PIN_AT_RUN pins in a scratch copy of the mapping annotations.

Two passes: file coordinates first (sha256 of the file at the evaluated tree,
revision = the evaluated commit), then evidence bindings/probe scope derived
from those resolved nodes. The committed document keeps the placeholders, so a
diff only ever shows real semantic changes.
"""
import hashlib
import json
import re
import sys
from pathlib import Path

DIRECTIVE = re.compile(r"<!--\s*@evidence-(node|link)\s+(.+?)\s*-->")


def digest_file(root: Path, relative: str) -> str | None:
    path = root / relative
    if not path.is_file():
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    root = Path(sys.argv[1])
    head = sys.argv[2]
    scope = json.loads((root / "evidence/core1-wal-fence/probe-scope.json").read_text())
    scope_hash = hashlib.sha256(json.dumps(scope, sort_keys=True, separators=(",", ":"),
                                           ensure_ascii=False).encode()).hexdigest()
    path = root / "evidence/core1-wal-fence/CORE1-MAPPING.md"
    text = path.read_text(encoding="utf-8")

    nodes = {}
    for match in DIRECTIVE.finditer(text):
        if match.group(1) == "node":
            payload = json.loads(match.group(2))
            nodes[payload["id"]] = payload

    def resolve(payload: dict) -> dict:
        payload = json.loads(json.dumps(payload))
        coordinate = payload.get("coordinate") or {}
        target = coordinate.get("path")
        if target:
            if coordinate.get("sha256") == "PIN_AT_RUN":
                resolved_digest = digest_file(root, target)
                if resolved_digest:
                    coordinate["sha256"] = resolved_digest
            if coordinate.get("revision") == "PIN_AT_RUN":
                coordinate["revision"] = head
        payload["coordinate"] = coordinate
        if isinstance(payload.get("bindings"), dict):
            for neighbour, binding in payload["bindings"].items():
                neighbour_node = nodes.get(neighbour) or {}
                neighbour_path = (neighbour_node.get("coordinate") or {}).get("path")
                if neighbour_path:
                    if binding.get("sha256") == "PIN_AT_RUN":
                        resolved_digest = digest_file(root, neighbour_path)
                        if resolved_digest:
                            binding["sha256"] = resolved_digest
                    if binding.get("revision") == "PIN_AT_RUN":
                        binding["revision"] = head
        source = payload.get("test_source")
        if isinstance(source, dict) and source.get("sha256") == "PIN_AT_RUN":
            resolved_digest = digest_file(root, source["path"])
            if resolved_digest:
                source["sha256"] = resolved_digest
        for field in ("environment_scope_hash", "expected_environment_scope_hash"):
            if payload.get(field) == "PIN_AT_RUN":
                payload[field] = scope_hash
        return payload

    def rewrite(match: re.Match) -> str:
        payload = json.loads(match.group(2))
        if match.group(1) == "node":
            payload = resolve(payload)
        return f"<!-- @evidence-{match.group(1)} {json.dumps(payload, ensure_ascii=False)} -->"

    path.write_text(DIRECTIVE.sub(rewrite, text), encoding="utf-8")
    print("mapping pins resolved at", head[:12])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
