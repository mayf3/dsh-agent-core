#!/usr/bin/env python3
"""Compile, audit, bind, execute conformance and reject negative controls.

Run from any directory. All generated files go to a new --out directory.
No network, repository writes, service starts or production state are needed.
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import time

sys.dont_write_bytecode = True
from binding import SOURCES, check, mutation_checks, replace_once, sha256

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
INPUTS = ["Admission.lean", "Conformance.lean", "Audit.lean", "verify.py", "binding.py",
          "binding.json", "check-conformance.mjs", "README.md", "lean-toolchain"]


def lean_code(source: str) -> str:
    """Strip nested Lean comments and string contents before escape checks."""
    result = []
    i = 0
    while i < len(source):
        if source.startswith("--", i):
            end = source.find("\n", i)
            i = len(source) if end < 0 else end
        elif source.startswith("/-", i):
            depth = 1
            i += 2
            while i < len(source) and depth:
                if source.startswith("/-", i):
                    depth += 1
                    i += 2
                elif source.startswith("-/", i):
                    depth -= 1
                    i += 2
                else:
                    i += 1
            if depth:
                raise AssertionError("Unclosed Lean comment")
            result.append(" ")
        elif source[i] == '"':
            i += 1
            while i < len(source):
                if source[i] == "\\":
                    i += 2
                elif source[i] == '"':
                    i += 1
                    break
                else:
                    i += 1
            result.append('""')
        else:
            result.append(source[i])
            i += 1
    return "".join(result)


def no_proof_escape(source: str) -> None:
    code = lean_code(source)
    if re.search(r"\b(sorry|admit|axiom|native_decide|unsafe|partial|implemented_by)\b", code):
        raise AssertionError("Forbidden proof escape or source-owned axiom/unsafe definition")
    if "skipKernelTC" in code:
        raise AssertionError("Kernel type checking cannot be disabled")


def resolve_executable(value: str) -> str:
    found = shutil.which(value)
    if found is None:
        raise FileNotFoundError(f"Executable not found: {value}")
    return str(Path(found).resolve())


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lean", required=True, help="Lean 4.19.0 executable")
    parser.add_argument("--node", default="node", help="Node.js 22 or newer executable")
    parser.add_argument("--out", type=Path, required=True, help="New or empty output directory")
    args = parser.parse_args()
    lean = resolve_executable(args.lean)
    node = resolve_executable(args.node)
    out = args.out.resolve()
    if out.exists() and any(out.iterdir()):
        parser.error("--out must be new or empty; existing evidence is never overwritten")
    out.mkdir(parents=True, exist_ok=True)
    build = out / "build"
    build.mkdir()
    env = dict(os.environ)
    env.pop("LEAN_SRC_PATH", None)
    env.pop("LEAN_SYSROOT", None)
    env["LEAN_PATH"] = str(build)
    commands = []
    report = {
        "schema_version": 1, "status": "RUNNING",
        "started_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "root": str(ROOT), "output": str(out),
        "platform": platform.platform(), "python": sys.version,
        "scope": "PR715 scheduler admission-order finite stable-population proof slice",
        "effect_boundary": "isolated source reads, local Lean/Node processes, output files only",
        "commands": commands,
    }

    def run(argv: list[str], log: str, *, expected_success: bool = True, timeout: int = 180) -> str:
        began = time.monotonic()
        result = subprocess.run(argv, cwd=ROOT, env=env, text=True, capture_output=True, timeout=timeout)
        text = result.stdout + result.stderr
        (out / log).write_text(text)
        commands.append({"argv": argv, "cwd": str(ROOT), "exit_code": result.returncode,
                         "duration_seconds": round(time.monotonic() - began, 3),
                         "log": log, "log_sha256": sha256(text.encode()),
                         "expected_success": expected_success})
        if expected_success and result.returncode != 0:
            raise AssertionError(f"Command failed ({result.returncode}); see {out / log}")
        if not expected_success:
            if result.returncode == 0 or "error:" not in text or not any(
                    marker in text for marker in ["omega could not prove", "unsolved goals"]):
                raise AssertionError(f"Negative Lean control did not produce a compilation error: {log}")
        return text

    try:
        lean_version = run([lean, "--version"], "lean-version.log")
        if not re.search(r"version 4\.19\.0(?:,|\s)", lean_version):
            raise AssertionError("This slice is pinned to Lean 4.19.0")
        node_version = run([node, "--version"], "node-version.log")
        if int(node_version.strip().lstrip("v").split(".")[0]) < 22:
            raise AssertionError("Node.js 22 or newer is required")
        report["toolchain"] = {"lean": lean_version.strip(), "node": node_version.strip(),
                               "lean_binary_sha256": sha256(Path(lean).read_bytes()),
                               "node_binary_sha256": sha256(Path(node).read_bytes())}
        report["git_head_at_verification"] = run(["git", "rev-parse", "HEAD"], "git-head.log").strip()
        report["git_status_at_verification"] = run(["git", "status", "--short"], "git-status.log").splitlines()
        if (HERE / "lean-toolchain").read_text().strip() != "leanprover/lean4:v4.19.0":
            raise AssertionError("Slice lean-toolchain pin changed")
        manifest = json.loads((HERE / "binding.json").read_text())
        sources, slices = check(ROOT, manifest)
        (out / "slices.json").write_text(json.dumps(slices, indent=2) + "\n")
        report["structural_negative_controls"] = mutation_checks(sources)
        report["source_sha256"] = {
            **{path: sha256((ROOT / path).read_bytes()) for path in SOURCES.values()},
            **{str((HERE / name).relative_to(ROOT)): sha256((HERE / name).read_bytes()) for name in INPUTS},
        }
        for name, allowed_imports in [("Admission", ["Std"]), ("Conformance", ["Admission"])]:
            source = (HERE / f"{name}.lean").read_text()
            no_proof_escape(source)
            imports = re.findall(r"^import\s+(\S+)\s*$", lean_code(source), re.M)
            if imports != allowed_imports:
                raise AssertionError(f"Unexpected imports in {name}: {imports}")
            run([lean, "-DwarningAsError=true", "-o", str(build / f"{name}.olean"),
                 str(HERE / f"{name}.lean")], f"compile-{name}.log")
        audit = run([lean, "-DwarningAsError=true", str(HERE / "Audit.lean")], "axiom-audit.log")
        audit_lines = [line for line in audit.splitlines() if line.startswith("AXIOMS|")]
        audited_names = {line.split("|")[1] for line in audit_lines}
        theorems = re.findall(r"^theorem\s+(\w+)", lean_code((HERE / "Admission.lean").read_text()), re.M)
        for theorem in theorems:
            if "SchedulerAdmission." + theorem not in audited_names:
                raise AssertionError(f"Theorem missing from module-wide audit: {theorem}")
        summary = re.search(r"AUDIT_COMPLETE\|safe=(\d+)\|unsafe_generated=(\d+)", audit)
        if summary is None or int(summary[1]) != len(audit_lines) or len(audit_lines) < 100:
            raise AssertionError("Incomplete safe declaration inventory")
        axioms = sorted({axiom for line in audit_lines for axiom in line.split("|")[2].split(",") if axiom})
        if not set(axioms).issubset({"propext", "Quot.sound", "Classical.choice"}):
            raise AssertionError(f"Unexpected axiom dependencies: {axioms}")
        report["proof_audit"] = {"all_safe_compiled_declarations": int(summary[1]),
                                 "generated_unsafe_or_partial_implementation_helpers": int(summary[2]),
                                 "theorems": theorems, "logical_axioms_used": axioms,
                                 "source_owned_axioms": 0, "proof_escapes": 0}
        run([lean, "-DwarningAsError=true", "--run", str(HERE / "Conformance.lean")], "vectors.jsonl")
        run([node, str(HERE / "check-conformance.mjs"), "--root", str(ROOT),
             "--vectors", str(out / "vectors.jsonl"), "--slices", str(out / "slices.json"),
             "--out", str(out)], "conformance.log")
        report["conformance"] = json.loads((out / "conformance.json").read_text())
        original = (HERE / "Admission.lean").read_text()
        bad_models = [
            ("constant-admission-age", "if admitted = job then prior.length + 1 else latest prior job",
             "if admitted = job then 1 else latest prior job"),
            ("false-N-minus-two-bound", ": trace.length ≤ population.length - 1 := by",
             ": trace.length ≤ population.length - 2 := by"),
        ]
        for label, old, new in bad_models:
            mutant = out / f"negative-{label}.lean"
            mutant.write_text(replace_once(original, old, new))
            run([lean, "-DwarningAsError=true", "--root", str(out), str(mutant)],
                f"negative-{label}.log", expected_success=False)
        report["lean_negative_controls"] = [label for label, _, _ in bad_models]
        final_hashes = {path: sha256((ROOT / path).read_bytes()) for path in report["source_sha256"]}
        report["source_sha256_at_end"] = final_hashes
        report["input_hashes_stable"] = final_hashes == report["source_sha256"]
        if not report["input_hashes_stable"]:
            raise AssertionError("A bound input changed during verification")
        report["status"] = "PASS"
        report["limitations"] = [
            "Model theorem plus finite executable conformance and structural binding, not JavaScript semantic refinement.",
            "Stable finite population/definition ordinals, append-preserved history, exclusive scheduler and successful operations are explicit boundary premises.",
            "Continuous target eligibility, future polls and available capacity are needed to turn an admission-count bound into eventual admission; no wall-clock SLA is proved.",
            "Source method observations use in-memory dependency seams, not real lease, filesystem durability or external invoker execution.",
        ]
    except Exception as error:
        report["status"] = "FAIL"
        report["error"] = f"{type(error).__name__}: {error}"
    finally:
        report["finished_utc"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        report["output_sha256"] = {str(path.relative_to(out)): sha256(path.read_bytes())
                                   for path in sorted(out.rglob("*")) if path.is_file()}
        (out / "verification.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({"status": report["status"], "receipt": str(out / "verification.json"),
                      "error": report.get("error")}))
    return 0 if report["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
