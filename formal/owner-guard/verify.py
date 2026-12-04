#!/usr/bin/env python3
"""Verify owner-guard Lean 4 mutual-exclusion proofs, JS conformance, and legacy counterexample reproduction."""
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LEAN_FILE = ROOT / "formal" / "owner-guard" / "OwnerMutex.lean"
TEST_FILE = ROOT / "packages" / "owner-guard" / "test" / "owner-guard.test.js"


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
    res = subprocess.run([lean_bin, str(LEAN_FILE)], capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"Lean verification failed:\n{res.stdout}\n{res.stderr}")
    if "sorryAx" in res.stdout or "sorryAx" in res.stderr:
        raise RuntimeError(f"Unexpected sorryAx in Lean output:\n{res.stdout}")
    if "warning:" in res.stdout or "warning:" in res.stderr:
        raise RuntimeError(f"Unexpected Lean warnings:\n{res.stdout}\n{res.stderr}")
    return {"lean_exit": res.returncode, "axioms_output": res.stdout.strip()}


def check_legacy_counterexample_in_node() -> dict:
    """Negative control: reproduce the exact Lean Legacy counterexample in real Node fs,
    confirming legacy unguarded unlinkSync grants ownership to 2 live processes simultaneously,
    while the repaired packages/owner-guard/src/index.js grants ownership to at most 1."""
    script = """
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireOwnerLock, readLockIdentity } from './packages/owner-guard/src/index.js';

function legacyAcquire(lockPath, myPid, pidAlive, onBeforeUnlink) {
  const payload = `${myPid}\\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 });
      return { acquired: true, pid: myPid };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const raw = readFileSync(lockPath, 'utf8');
      const holderPid = Number.parseInt(raw.trim().split('\\n')[0] ?? '', 10);
      if (pidAlive(holderPid)) throw new Error(`live:${holderPid}`);
      onBeforeUnlink?.();
      try { unlinkSync(lockPath); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
    }
  }
  throw new Error('failed');
}

const dir = mkdtempSync(join(tmpdir(), 'owner-guard-negctrl-'));
try {
  const livePids = new Set([2002, 3003]);
  const pidAlive = (p) => livePids.has(p);

  // 1. Legacy algorithm on dead owner 1001: BOTH live 2002 and live 3003 acquire!
  const legacyLock = join(dir, 'legacy.lock');
  writeFileSync(legacyLock, '1001\\n', 'utf8');
  let legacyC = null;
  const legacyB = legacyAcquire(legacyLock, 2002, pidAlive, () => {
    legacyC = legacyAcquire(legacyLock, 3003, pidAlive);
  });
  assert.equal(legacyB.acquired, true);
  assert.equal(legacyC.acquired, true);

  // 2. Repaired algorithm on the exact same dead-owner interleaving: ONLY 3003 acquires!
  const fixedLock = join(dir, 'fixed.lock');
  writeFileSync(fixedLock, '1001\\n', 'utf8');
  let fixedC = null;
  let fixedBRejected = false;
  try {
    acquireOwnerLock(fixedLock, {
      pid: 2002,
      pidAlive,
      hooks: {
        beforeReclaimAcquire() {
          fixedC = acquireOwnerLock(fixedLock, { pid: 3003, pidAlive });
        },
      },
    });
  } catch (err) {
    fixedBRejected = /already owned by live process 3003/.test(err.message);
  }
  assert.equal(fixedBRejected, true);
  assert.equal(fixedC.pid, 3003);
  assert.equal(readLockIdentity(fixedLock).ino, fixedC.ino);
  console.log(JSON.stringify({
    legacy_simultaneous_live_owners: 2,
    repaired_simultaneous_live_owners: 1,
    repaired_preserved_c_inode: true,
  }));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
"""
    res = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(res.stdout)


def main() -> int:
    lean_bin = find_lean()
    lean_info = check_lean(lean_bin)
    test_res = subprocess.run(
        ["node", "--test", str(TEST_FILE)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        check=False,
    )
    if test_res.returncode != 0:
        raise RuntimeError(f"owner-guard tests failed:\n{test_res.stdout}\n{test_res.stderr}")
    neg_ctrl = check_legacy_counterexample_in_node()
    print(json.dumps({
        "status": "PASS",
        "lean": lean_info,
        "tests_exit": test_res.returncode,
        "legacy_vs_repaired_control": neg_ctrl,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
