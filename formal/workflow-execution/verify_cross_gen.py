#!/usr/bin/env python3
"""Verify workflow-execution cross-generation isolation Lean proofs, observation-cas conformance, and CAS mutation controls."""
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LEAN_FILE = ROOT / "formal" / "workflow-execution" / "CrossGenerationIsolation.lean"
CAS_DIR = ROOT / "packages" / "workflow-execution" / "test" / "observation-cas"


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


def run_observation_cas_suite(cwd: Path, cas_dir: Path) -> subprocess.CompletedProcess:
    tests = sorted(str(p) for p in cas_dir.glob("*.test.js"))
    return subprocess.run(
        ["node", "--test", *tests],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        check=False,
    )


def check_cas_mutations() -> list[dict]:
    """Negative controls: breaking either attemptId check OR generation check in staleObservation MUST fail observation-cas."""
    mutations = [
        (
            "drop_generation_check_in_staleObservation",
            "src/attempt-identity.js",
            "if (current.attemptId === observation.expectedAttemptId\n    && (current.generation ?? 1) === observation.expectedGeneration) return undefined",
            "if (current.attemptId === observation.expectedAttemptId) return undefined",
        ),
        (
            "drop_attemptId_check_in_staleObservation",
            "src/attempt-identity.js",
            "if (current.attemptId === observation.expectedAttemptId\n    && (current.generation ?? 1) === observation.expectedGeneration) return undefined",
            "if ((current.generation ?? 1) === observation.expectedGeneration) return undefined",
        ),
        (
            "disable_staleObservation_completely",
            "src/attempt-identity.js",
            "if (current.attemptId === observation.expectedAttemptId\n    && (current.generation ?? 1) === observation.expectedGeneration) return undefined",
            "return undefined",
        ),
    ]
    results = []
    for name, rel_path, target, replacement in mutations:
        with tempfile.TemporaryDirectory(prefix=f"wfe-cas-mut-{name}-") as tmp:
            tmp_root = Path(tmp)
            pkg_root = tmp_root / "packages"
            pkg_root.mkdir()
            (tmp_root / "package.json").write_text('{"type":"module"}\n', encoding="utf-8")
            shutil.copytree(ROOT / "packages" / "workflow-execution", pkg_root / "workflow-execution")
            (pkg_root / "scheduler").symlink_to(ROOT / "packages" / "scheduler")

            mut_file = pkg_root / "workflow-execution" / rel_path
            src = mut_file.read_text(encoding="utf-8")
            if src.count(target) != 1:
                raise RuntimeError(f"Mutation target for {name} matched {src.count(target)} times in {rel_path}")
            mut_file.write_text(src.replace(target, replacement, 1), encoding="utf-8")

            res = run_observation_cas_suite(tmp_root, pkg_root / "workflow-execution" / "test" / "observation-cas")
            if res.returncode == 0:
                raise RuntimeError(f"NEGATIVE CONTROL FAILED: mutation {name} unexpectedly passed!")
            results.append({"mutation": name, "detected": True, "exit_code": res.returncode})
    return results


def main() -> int:
    lean_bin = find_lean()
    lean_info = check_lean(lean_bin)
    cas_res = run_observation_cas_suite(ROOT, CAS_DIR)
    if cas_res.returncode != 0:
        raise RuntimeError(f"observation-cas suite failed:\n{cas_res.stdout}\n{cas_res.stderr}")
    # Also run targeted mutation controls against ledger-identity.test.js + process-race.test.js
    mutations = check_cas_mutations()
    print(json.dumps({
        "status": "PASS",
        "lean": lean_info,
        "observation_cas_exit": cas_res.returncode,
        "cas_mutation_negative_controls": mutations,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
