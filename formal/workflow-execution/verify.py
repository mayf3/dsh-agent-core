#!/usr/bin/env python3
"""Verify workflow-execution 3-entry WAL fence Lean proofs, JS conformance, and 3-entry mutation controls."""
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LEAN_FILE = ROOT / "formal" / "workflow-execution" / "ThreeEntryWalFence.lean"
TEST_FILE = ROOT / "packages" / "workflow-execution" / "test" / "three-entry-wal-fence.test.js"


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


def check_lean_js_classifier_differential(lean_bin: str) -> int:
    mapping = [
        ("turnFenced", "AGENT_PROCESS_TURN_FENCED"),
        ("recoveryStartupBlocked", "AGENT_PROCESS_RECOVERY_STARTUP_BLOCKED"),
        ("credentialUnavailable", "credential_unavailable"),
        ("http5xx", "http_5xx"),
        ("timeout", "timeout"),
        ("transportFailure", "transport_failure"),
        ("agentDisabled", "AGENT_DISABLED"),
        ("engineError", "engine_error"),
    ]
    eval_lines = [
        LEAN_FILE.read_text(encoding="utf-8"),
        "open WorkflowExecution.ThreeEntryWalFence in",
        "#eval (do",
    ]
    for ctor, js_code in mapping:
        eval_lines.append(
            f'  IO.println s!"{js_code}|{{repr (classifyRejection .{ctor})}}"'
        )
    eval_lines.append("  : IO Unit)")
    with tempfile.NamedTemporaryFile("w", suffix=".lean", delete=False, encoding="utf-8") as tf:
        tf.write("\n".join(eval_lines))
        tmp_lean = Path(tf.name)
    try:
        lean_res = subprocess.run([lean_bin, str(tmp_lean)], capture_output=True, text=True)
        if lean_res.returncode != 0:
            raise RuntimeError(f"Lean classifier eval failed:\n{lean_res.stdout}\n{lean_res.stderr}")
    finally:
        tmp_lean.unlink(missing_ok=True)

    lean_cls = {}
    for line in lean_res.stdout.splitlines():
        if "|" in line and "depends on axioms" not in line:
            code, val = line.split("|", 1)
            lean_cls[code] = "trusted_not_executed" if "trustedNotExecuted" in val else "effect_unknown"

    js_script = """
import { classifyDeliveryFailure } from './packages/workflow-execution/src/delivery-reentry.js';
const codes = JSON.parse(process.argv[1]);
const out = {};
for (const c of codes) {
  out[c] = classifyDeliveryFailure({ phase: 'delivery_failed', reason: `delivery_rejected:${c}` });
}
console.log(JSON.stringify(out));
"""
    js_res = subprocess.run(
        ["node", "--input-type=module", "-e", js_script, json.dumps([c for _, c in mapping])],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        check=True,
    )
    js_cls = json.loads(js_res.stdout)
    assert len(lean_cls) == len(mapping)
    for _, code in mapping:
        assert lean_cls[code] == js_cls[code], f"Mismatch for {code}: lean={lean_cls[code]} js={js_cls[code]}"
    return len(mapping)


def run_node_conformance(cwd: Path, test_path: Path) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["node", "--test", str(test_path)],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        check=False,
    )


def check_three_entry_mutations() -> list[dict]:
    """Negative control: removing the WAL fence from ANY ONE of the 3 entries MUST fail conformance."""
    mutations = [
        (
            "entry1_normalAdmit_drop_fence",
            "src/engine.js",
            "recordDeliveryStarted(prepareRecoveryObservation?.(attempt, request))",
            "// MUTATED: WAL fence removed for negative control",
        ),
        (
            "entry2_ownerResume_drop_fence",
            "src/owner-assistance-resume-engine.js",
            "recordDeliveryStarted()",
            "// MUTATED: WAL fence removed for negative control",
        ),
        (
            "entry3_blockedRecovery_drop_fence",
            "src/recovery/operation.js",
            "await record.deliveryStarted()",
            "// MUTATED: WAL fence removed for negative control",
        ),
    ]
    results = []
    for name, rel_path, target, replacement in mutations:
        with tempfile.TemporaryDirectory(prefix=f"wfe-mut-{name}-") as tmp:
            tmp_root = Path(tmp)
            pkg_root = tmp_root / "packages"
            pkg_root.mkdir()
            (tmp_root / "package.json").write_text('{"type":"module"}\n', encoding="utf-8")
            shutil.copytree(ROOT / "packages" / "workflow-execution", pkg_root / "workflow-execution")
            (pkg_root / "scheduler").symlink_to(ROOT / "packages" / "scheduler")

            mut_file = pkg_root / "workflow-execution" / rel_path
            src = mut_file.read_text(encoding="utf-8")
            count = src.count(target)
            if count != 1:
                raise RuntimeError(f"Mutation target for {name} matched {count} times in {rel_path}")
            mut_file.write_text(src.replace(target, replacement, 1), encoding="utf-8")

            res = run_node_conformance(tmp_root, pkg_root / "workflow-execution" / "test" / "three-entry-wal-fence.test.js")
            if res.returncode == 0:
                raise RuntimeError(f"NEGATIVE CONTROL FAILED: mutation {name} unexpectedly passed!")
            results.append({"mutation": name, "detected": True, "exit_code": res.returncode})
    return results


def main() -> int:
    lean_bin = find_lean()
    lean_info = check_lean(lean_bin)
    diff_count = check_lean_js_classifier_differential(lean_bin)
    base_res = run_node_conformance(ROOT, TEST_FILE)
    if base_res.returncode != 0:
        raise RuntimeError(f"Base 3-entry conformance failed:\n{base_res.stdout}\n{base_res.stderr}")
    mutations = check_three_entry_mutations()
    print(json.dumps({
        "status": "PASS",
        "lean": lean_info,
        "classifier_differential_cases": diff_count,
        "conformance_exit": base_res.returncode,
        "mutation_negative_controls": mutations,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
