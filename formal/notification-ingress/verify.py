#!/usr/bin/env python3
"""Verify notification-ingress UTF-8 storage encoding Lean proofs and JS conformance."""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LEAN_FILE = ROOT / "formal" / "notification-ingress" / "StorageEncoding.lean"


def find_lean() -> str:
    res = subprocess.run(
        ["elan", "which", "lean"],
        env={"ELAN_TOOLCHAIN": "leanprover/lean4:v4.19.0", "PATH": "/Users/yanfenma/.elan/bin:/usr/bin:/bin"},
        capture_output=True,
        text=True,
    )
    if res.returncode == 0 and res.stdout.strip():
        return res.stdout.strip()
    return "lean"


def check_lean(lean_bin: str) -> dict:
    probe = """
import formal.«notification-ingress».StorageEncoding
"""
    res = subprocess.run([lean_bin, str(LEAN_FILE)], capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"Lean verification failed:\n{res.stdout}\n{res.stderr}")
    if "sorryAx" in res.stdout or "sorryAx" in res.stderr:
        raise RuntimeError(f"Unexpected sorryAx in Lean output:\n{res.stdout}")
    if "warning:" in res.stdout or "warning:" in res.stderr:
        raise RuntimeError(f"Unexpected Lean warnings:\n{res.stdout}\n{res.stderr}")
    return {"lean_exit": res.returncode, "axioms_output": res.stdout.strip()}


def check_lean_node_differential(lean_bin: str) -> list[dict]:
    cases = [
        ("ascii", "notice01"),
        ("chinese", "例行通知"),
        ("latin2byte", "café-naïve"),
        ("emoji", "🚀通知-αβ"),
        ("escaped", 'line1\n"quoted"\\例行'),
    ]
    eval_lines = [
        LEAN_FILE.read_text(encoding="utf-8"),
        "open NotificationIngress.StorageEncoding in",
        "#eval (do",
    ]
    for name, s in cases:
        escaped = s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
        eval_lines.append(
            f'  let s_{name} := "{escaped}".toList'
        )
        eval_lines.append(
            f'  IO.println s!"{name}|{{utf16UnitLen s_{name}}}|{{utf8ByteLen s_{name}}}|{{encodeUtf8 s_{name}}}|{{decodeUtf8 (encodeUtf8 s_{name}) == some s_{name}}}"'
        )
    eval_lines.append("  : IO Unit)")
    with tempfile.NamedTemporaryFile("w", suffix=".lean", delete=False, encoding="utf-8") as tf:
        tf.write("\n".join(eval_lines))
        tmp_lean = Path(tf.name)
    try:
        lean_res = subprocess.run([lean_bin, str(tmp_lean)], capture_output=True, text=True)
        if lean_res.returncode != 0:
            raise RuntimeError(f"Lean eval failed:\n{lean_res.stdout}\n{lean_res.stderr}")
    finally:
        tmp_lean.unlink(missing_ok=True)

    lean_map = {}
    for line in lean_res.stdout.splitlines():
        if "|" in line and "depends on axioms" not in line:
            parts = line.split("|")
            if len(parts) == 5:
                name, u16, u8, enc, rt = parts
                lean_map[name] = {
                    "utf16": int(u16),
                    "utf8": int(u8),
                    "bytes": json.loads(enc),
                    "roundtrip": rt == "true",
                }

    node_script = """
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotificationIdempotencyStore, canonicalPayloadHash } from './packages/notification-ingress/src/idempotency.js';

const cases = JSON.parse(process.argv[1]);
const work = mkdtempSync(join(tmpdir(), 'ni-lean-diff-'));
const results = [];
try {
  for (const [name, requestId] of cases) {
    const storeFile = join(work, name, 'idempotency.json');
    const store = new NotificationIdempotencyStore({ storeFile, sweepIntervalMs: 0 });
    const body = { requestId, agentId: 'agt_example', sessionMode: 'main', message: 'hello' };
    await store.reserve({ callerPrincipalId: 'fixture-caller', requestId, payloadHash: canonicalPayloadHash(body) });
    const serialized = store.serializeDocument();
    const expected = Buffer.from(serialized, 'utf8');
    const actual = readFileSync(storeFile);
    store.stop();
    const reopened = new NotificationIdempotencyStore({ storeFile, sweepIntervalMs: 0 });
    const row = reopened.lookup('fixture-caller', requestId);
    reopened.stop();
    assert.equal(actual.equals(expected), true);
    assert.equal(row.state, 'outcome_unknown');
    assert.equal(row.requestId, requestId);
    const reqBuf = Buffer.from(requestId, 'utf8');
    results.push({
      name,
      utf16: requestId.length,
      utf8: reqBuf.length,
      bytes: Array.from(reqBuf),
      fileBytesMatch: actual.equals(expected),
      reopenedState: row.state,
    });
  }
  console.log(JSON.stringify(results));
} finally {
  rmSync(work, { recursive: true, force: true });
}
"""
    node_res = subprocess.run(
        ["node", "--input-type=module", "-e", node_script, json.dumps(cases)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        check=True,
    )
    node_results = json.loads(node_res.stdout)
    for row in node_results:
        l = lean_map[row["name"]]
        assert l["roundtrip"] is True, f"Lean roundtrip failed for {row['name']}"
        assert l["utf16"] == row["utf16"], f"UTF-16 mismatch for {row['name']}"
        assert l["utf8"] == row["utf8"], f"UTF-8 mismatch for {row['name']}"
        assert l["bytes"] == row["bytes"], f"Byte encoding mismatch for {row['name']}"
        assert row["fileBytesMatch"] is True
        assert row["reopenedState"] == "outcome_unknown"
    return node_results


def main() -> int:
    lean_bin = find_lean()
    lean_info = check_lean(lean_bin)
    diff = check_lean_node_differential(lean_bin)
    print(json.dumps({"status": "PASS", "lean": lean_info, "differential_cases": len(diff)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
