#!/usr/bin/env python3
"""Compile, scan, audit and negatively control the HR escalation fence model.

Run from any directory. All generated files go to a new --out directory.
No network, repository writes, service starts or production state are needed.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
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

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
MODEL_FILE = "HrEscalationFence.lean"
NAMESPACE = "DshAgentCore.HrEscalationFence"
TOOLCHAIN = "leanprover/lean4:v4.19.0"
ALLOWED_AXIOMS = {"propext", "Quot.sound", "Classical.choice"}
REQUIRED_FORBIDDEN_TOKENS = [
    "sorry", "admit", "axiom", "native_decide", "unsafe", "partial",
    "run_tac", "run_elab", "implemented_by",
]
REQUIRED_CONTRACTS = [
    "CTR-WTE-001", "CTR-WTE-002", "CTR-WTE-003",
    "CTR-WTE-004", "CTR-WTE-005", "CTR-WTE-006",
]
INPUTS = [
    MODEL_FILE, "model-manifest.json", "verify.py", "README.md", "lean-toolchain",
]


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def replace_once(source: str, old: str, new: str) -> str:
    count = source.count(old)
    if count != 1:
        raise AssertionError(f"Mutation target matched {count} times: {old[:80]!r}")
    return source.replace(old, new, 1)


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


def no_proof_escape(source: str, tokens: list[str]) -> None:
    code = lean_code(source)
    pattern = r"\b(?:" + "|".join(re.escape(token) for token in tokens) + r")\b"
    match = re.search(pattern, code)
    if match is not None:
        raise AssertionError(f"Forbidden proof escape or source-owned declaration token: {match.group(0)}")
    if "skipKernelTC" in code:
        raise AssertionError("Kernel type checking cannot be disabled")


def resolve_executable(value: str) -> str:
    found = shutil.which(value)
    if found is None:
        raise FileNotFoundError(f"Executable not found: {value}")
    return str(Path(found).resolve())


AUDIT_TEMPLATE = """import HrEscalationFence
import Lean

/- Audit every safe compiled declaration owned by the model module,
including generated/private definitions outside the public namespace.
Only the three standard logical axioms are allowed. Compiler-generated
helpers are inventoried separately and are not proof evidence.
-/
open Lean Elab Command

elab "#audit_hr_escalation_fence" : command => do
  let env ← getEnv
  let some modelIdx := env.getModuleIdx? `HrEscalationFence
    | throwError "HrEscalationFence module missing"
  let declarations := env.constants.toList.filter fun (name, _) =>
    env.getModuleIdxFor? name == some modelIdx
  if declarations.isEmpty then throwError "Empty model declaration inventory"
  let allowed := [`propext, `Classical.choice, `Quot.sound]
  let mut safeCount := 0
  let mut unsafeCount := 0
  for (name, info) in declarations do
    if info.isUnsafe || info.isPartial then
      if info.isTheorem then throwError "A theorem cannot be excluded: {name}"
      unsafeCount := unsafeCount + 1
      logInfo m!"NONPROOF_GENERATED|{name}|unsafe={info.isUnsafe}|partial={info.isPartial}"
    else
      match info with
      | .axiomInfo _ => throwError "Slice-owned axiom: {name}"
      | _ => pure ()
      let axioms ← collectAxioms name
      for ax in axioms do
        unless allowed.contains ax do
          throwError "Disallowed axiom {ax} in {name}"
      safeCount := safeCount + 1
      let labels := String.intercalate "," (axioms.toList.map toString)
      logInfo m!"AXIOMS|{name}|{labels}"
  logInfo m!"AUDIT_COMPLETE|safe={safeCount}|unsafe_generated={unsafeCount}"

#audit_hr_escalation_fence
"""


def validate_manifest(manifest: object, source_theorems: list[str]) -> dict:
    if not isinstance(manifest, dict):
        raise AssertionError("model-manifest.json must be a JSON object")
    expected = {
        "schema_version": 1,
        "spec_id": "AGENT_CORE_TIMER_ESCALATION_V1",
        "model": "HrEscalationFence",
        "namespace": NAMESPACE,
        "model_file": MODEL_FILE,
        "toolchain_file": "lean-toolchain",
        "lean_toolchain": TOOLCHAIN,
    }
    for key, value in expected.items():
        if manifest.get(key) != value:
            raise AssertionError(f"Manifest {key} must be {value!r}")
    if manifest.get("imports") != ["Std"]:
        raise AssertionError("Manifest imports must be exactly ['Std']")
    if set(manifest.get("allowed_axioms", [])) != ALLOWED_AXIOMS:
        raise AssertionError("Manifest allowed_axioms must be the three standard axioms")
    forbidden = manifest.get("forbidden_source_tokens", [])
    if not isinstance(forbidden, list) or not set(REQUIRED_FORBIDDEN_TOKENS).issubset(forbidden):
        raise AssertionError("Manifest forbidden_source_tokens misses required tokens")
    if manifest.get("theorems") != source_theorems:
        raise AssertionError("Manifest theorem list differs from model theorem declarations")
    if not source_theorems or len(source_theorems) != len(set(source_theorems)):
        raise AssertionError("Theorems must be present and unique")
    contracts = manifest.get("contracts")
    if not isinstance(contracts, list) or [c.get("id") for c in contracts] != REQUIRED_CONTRACTS:
        raise AssertionError("Manifest contracts must list CTR-WTE-001 through CTR-WTE-006 in order")
    assigned: set[str] = set()
    theorem_set = set(source_theorems)
    for contract in contracts:
        names = contract.get("theorems")
        if not isinstance(names, list) or not names:
            raise AssertionError(f"Contract {contract.get('id')} has no theorem mapping")
        for name in names:
            if name not in theorem_set:
                raise AssertionError(f"Unknown theorem in contract {contract.get('id')}: {name}")
            assigned.add(name)
    if assigned != theorem_set:
        missing = sorted(theorem_set - assigned)
        raise AssertionError(f"Theorems not assigned to any contract: {missing}")
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lean", required=True, help="Lean 4.19.0 executable")
    parser.add_argument("--out", type=Path, required=True, help="New or empty output directory")
    args = parser.parse_args()
    lean = resolve_executable(args.lean)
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
        "schema_version": 1,
        "status": "RUNNING",
        "started_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "root": str(ROOT),
        "output": str(out),
        "platform": platform.platform(),
        "python": sys.version,
        "scope": "Stage 1.5 HR Escalation Fence model for CTR-WTE-001 through CTR-WTE-006",
        "effect_boundary": "isolated source reads, local Lean processes, output files only",
        "commands": commands,
    }

    def run(argv: list[str], log: str, *, expected_success: bool = True, timeout: int = 180) -> str:
        began = time.monotonic()
        result = subprocess.run(argv, cwd=ROOT, env=env, text=True, capture_output=True, timeout=timeout)
        text = result.stdout + result.stderr
        (out / log).write_text(text)
        commands.append({
            "argv": argv,
            "cwd": str(ROOT),
            "exit_code": result.returncode,
            "duration_seconds": round(time.monotonic() - began, 3),
            "log": log,
            "log_sha256": sha256(text.encode()),
            "expected_success": expected_success,
        })
        if expected_success and result.returncode != 0:
            raise AssertionError(f"Command failed ({result.returncode}); see {out / log}")
        if not expected_success:
            if result.returncode == 0 or "error:" not in text:
                raise AssertionError(f"Negative Lean control did not fail with a Lean error: {log}")
            if not any(marker in text for marker in [
                "unsolved goals", "type mismatch", "application type mismatch",
                "omega could not prove", "failed to synthesize",
            ]):
                raise AssertionError(f"Negative Lean control failed without a proof error marker: {log}")
        return text

    try:
        lean_version = run([lean, "--version"], "lean-version.log")
        if not re.search(r"version 4\.19\.0(?:,|\s)", lean_version):
            raise AssertionError("This slice is pinned to Lean 4.19.0")
        report["toolchain"] = {
            "lean": lean_version.strip(),
            "lean_binary_sha256": sha256(Path(lean).read_bytes()),
        }
        report["git_head_at_verification"] = run(
            ["git", "rev-parse", "HEAD"], "git-head.log").strip()
        report["git_status_at_verification"] = run(
            ["git", "status", "--short"], "git-status.log").splitlines()
        if (HERE / "lean-toolchain").read_text().strip() != TOOLCHAIN:
            raise AssertionError("Slice lean-toolchain pin changed")

        source = (HERE / MODEL_FILE).read_text()
        source_theorems = re.findall(r"^theorem\s+(\w+)", lean_code(source), re.M)
        manifest = validate_manifest(
            json.loads((HERE / "model-manifest.json").read_text()),
            source_theorems,
        )
        forbidden = manifest["forbidden_source_tokens"]
        no_proof_escape(source, forbidden)
        imports = re.findall(r"^import\s+(\S+)\s*$", lean_code(source), re.M)
        if imports != manifest["imports"]:
            raise AssertionError(f"Unexpected imports: {imports}")
        report["source_scan"] = {
            "forbidden_source_tokens_banned": forbidden,
            "forbidden_token_hits": 0,
            "imports": imports,
        }
        report["manifest"] = {
            "spec_id": manifest["spec_id"],
            "model": manifest["model"],
            "namespace": manifest["namespace"],
            "contracts": [c["id"] for c in manifest["contracts"]],
            "theorem_count": len(source_theorems),
        }

        initial_hashes = {
            str((HERE / name).relative_to(ROOT)): sha256((HERE / name).read_bytes())
            for name in INPUTS
        }
        report["source_sha256"] = initial_hashes
        report["model_sha256"] = sha256(source.encode())

        run(
            [lean, "-DwarningAsError=true", "-o", str(build / "HrEscalationFence.olean"),
             str(HERE / MODEL_FILE)],
            "compile-model.log",
        )
        audit_path = out / "Audit.lean"
        audit_path.write_text(AUDIT_TEMPLATE)
        audit = run(
            [lean, "-DwarningAsError=true", str(audit_path)],
            "axiom-audit.log",
        )
        audit_lines = [line for line in audit.splitlines() if line.startswith("AXIOMS|")]
        audited_names = {line.split("|")[1] for line in audit_lines}
        for theorem in source_theorems:
            if f"{NAMESPACE}.{theorem}" not in audited_names:
                raise AssertionError(f"Theorem missing from module-wide audit: {theorem}")
        summary = re.search(r"AUDIT_COMPLETE\|safe=(\d+)\|unsafe_generated=(\d+)", audit)
        if summary is None or int(summary[1]) != len(audit_lines) or len(audit_lines) < len(source_theorems):
            raise AssertionError("Incomplete safe declaration inventory")
        axioms = sorted({
            axiom for line in audit_lines
            for axiom in line.split("|")[2].split(",") if axiom
        })
        if not set(axioms).issubset(ALLOWED_AXIOMS):
            raise AssertionError(f"Unexpected axiom dependencies: {axioms}")
        report["proof_audit"] = {
            "all_safe_compiled_declarations": int(summary[1]),
            "generated_unsafe_or_partial_implementation_helpers": int(summary[2]),
            "theorems": source_theorems,
            "theorem_count": len(source_theorems),
            "logical_axioms_used": axioms,
            "source_owned_axioms": 0,
            "proof_escapes": 0,
        }

        bad_models = [
            (
                "ack-without-durable-store",
                """        { s with
          store := { payload := r.payload, state := .pending } :: s.store
          lastHttp := some (.ok r.payload.key)
          taskSpawns := r.payload.key :: s.taskSpawns }""",
                """        { s with
          lastHttp := some (.ok r.payload.key) }""",
            ),
            (
                "stale-readback-writes-broker",
                "      HandlerStep s (.readback rb) { s with phase := .stopNoop }",
                "      HandlerStep s (.readback rb) "
                "{ s with phase := .stopNoop, brokerWrites := s.brokerWrites + 1 }",
            ),
            (
                "feishu-delivery-marks-resolved",
                """      SeparationStep s (.deliverFeishu result)
        { s with notification := result }""",
                """      SeparationStep s (.deliverFeishu result)
        { s with notification := result, resolvedRecord := true }""",
            ),
        ]
        for label, old, new in bad_models:
            mutant = out / f"negative-{label}.lean"
            mutant.write_text(replace_once(source, old, new))
            run(
                [lean, "-DwarningAsError=true", str(mutant)],
                f"negative-{label}.log",
                expected_success=False,
            )
        report["lean_negative_controls"] = [label for label, _, _ in bad_models]

        final_hashes = {
            str((HERE / name).relative_to(ROOT)): sha256((HERE / name).read_bytes())
            for name in INPUTS
        }
        report["source_sha256_at_end"] = final_hashes
        report["input_hashes_stable"] = final_hashes == initial_hashes
        if not report["input_hashes_stable"]:
            raise AssertionError("A bound input changed during verification")
        report["status"] = "PASS"
        report["limitations"] = manifest["limitations"]
    except Exception as error:
        report["status"] = "FAIL"
        report["error"] = f"{type(error).__name__}: {error}"
    finally:
        report["finished_utc"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        report["output_sha256"] = {
            str(path.relative_to(out)): sha256(path.read_bytes())
            for path in sorted(out.rglob("*")) if path.is_file()
        }
        (out / "verification.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({
        "status": report["status"],
        "receipt": str(out / "verification.json"),
        "error": report.get("error"),
    }))
    return 0 if report["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
