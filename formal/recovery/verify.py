#!/usr/bin/env python3
"""Reproduce the bounded G11 proof and code binding in a fresh code-only snapshot."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from urllib.parse import unquote, urlparse

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE / "checks"))
from audit import IMPORTS, check_sources, parse_inventory
from binding import check_binding
from http_binding import reintroduce_shadow, public_shadow_evidence
from runtime import mutations, sha
from snapshot import check_unchanged, prepare, proof_inputs, resolve_tool

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lean", required=True)
    parser.add_argument("--node", default="node")
    parser.add_argument("--dependency-root", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    lean, node = resolve_tool(args.lean), resolve_tool(args.node)
    out = args.out.resolve()
    if out.is_relative_to(ROOT) or out.exists():
        parser.error("--out must be a new path outside this repository")
    out.mkdir(parents=True)
    for directory in ["olean/Recovery", "logs", "coverage"]:
        (out / directory).mkdir(parents=True)
    receipt = {"status": "RUNNING", "startedUtc": datetime.now(timezone.utc).isoformat(),
        "commands": [], "scope": "bounded G11 recovery slice, not application refinement"}
    env = dict(os.environ, LEAN_PATH=str(out / "olean"), PYTHONDONTWRITEBYTECODE="1")
    for variable in ["LEAN_SRC_PATH", "LEAN_SYSROOT", "NODE_OPTIONS", "NODE_PATH"]:
        env.pop(variable, None)
    source = out / "source"
    formal = source / "formal/recovery"
    inputs, formal_inventory = {}, []

    def run(name, command, expected=0, extra_env=None, cwd=None):
        call_env = dict(env)
        call_env.update(extra_env or {})
        result = subprocess.run([str(a) for a in command], cwd=cwd or formal, env=call_env,
                                text=True, capture_output=True, timeout=60)
        log = out / "logs" / (name + ".log")
        log.write_text(result.stdout + result.stderr)
        receipt["commands"].append({"name": name, "argv": [str(a) for a in command],
            "cwd": str(cwd or formal), "exitCode": result.returncode, "log": str(log), "logSha256": sha(log)})
        if expected is not None and result.returncode != expected:
            raise RuntimeError(f"{name}: exit {result.returncode}; see {log}")
        return result

    try:
        manifest = json.loads((HERE / "binding.json").read_text())
        if manifest["status"] != "reviewable":
            raise RuntimeError("source binding has unresolved entries")
        formal_inventory = [str(p.relative_to(HERE)) for p in proof_inputs(HERE)]
        inputs, deps = prepare(ROOT, HERE, source, manifest, args.dependency_root)
        receipt["inputsBefore"] = inputs
        receipt["dependencies"] = deps
        for relative, expected in manifest["sources"].items():
            if inputs[relative]["sha256"] != expected:
                raise RuntimeError("bound source identity changed: " + relative)
        tool_inputs = {"tool:lean": {"path": str(lean), "sha256": sha(lean)},
                       "tool:node": {"path": str(node), "sha256": sha(node)},
                       "tool:python": {"path": sys.executable, "sha256": sha(sys.executable)}}
        inputs.update(tool_inputs)
        lean_version = run("lean-version", [lean, "--version"]).stdout.strip()
        if not re.search(r"version 4\.19\.0(?:,|\))", lean_version):
            raise RuntimeError("exact Lean 4.19.0 required")
        lean_prefix = Path(run("lean-prefix", [lean, "--print-prefix"]).stdout.strip())
        compiler = lean_prefix / "bin/lean"
        if not compiler.is_file():
            raise RuntimeError("compiler absent under reported Lean prefix")
        inputs["tool:lean-compiler"] = {"path": str(compiler), "sha256": sha(compiler)}
        node_version = run("node-version", [node, "--version"]).stdout.strip()
        receipt["tools"] = {"lean": lean_version, "node": node_version, "python": sys.version}
        receipt["sourceHead"] = run("source-head", ["git", "rev-parse", "HEAD"], cwd=ROOT).stdout.strip()
        receipt["gitStatusAtStart"] = run("git-status-start", ["git", "status", "--porcelain"], cwd=ROOT).stdout
        receipt["dirtyAtStart"] = bool(receipt["gitStatusAtStart"].strip())
        receipt["checkerSelftest"] = json.loads(run("checker-selftest",
            [sys.executable, "checks/checker_selftest.py"]).stdout)
        receipt["proofImports"] = check_sources(formal)
        flags = ["-j1", "-DwarningAsError=true"]
        for module in IMPORTS:
            run("compile-" + module, [lean, *flags, "-o", out / "olean/Recovery" / (module + ".olean"),
                                     "Recovery/" + module + ".lean"])
        audited = run("axiom-audit", [lean, *flags, "checks/Audit.lean"]).stdout
        inventory, receipt["audit"] = parse_inventory(audited)
        (out / "audit-inventory.json").write_text(json.dumps(inventory, indent=2) + "\n")
        receipt["audit"]["inventorySha256"] = sha(out / "audit-inventory.json")
        oracle = run("lean-oracle", [lean, *flags, "--run", "Recovery/Export.lean"]).stdout
        json.loads(oracle)
        (out / "oracle.json").write_text(oracle)
        receipt["oracleSha256"] = sha(out / "oracle.json")
        receipt["binding"] = check_binding(source, out / "binding")
        driver = formal / "checks/conformance.mjs"
        coverage_env = {"NODE_V8_COVERAGE": str(out / "coverage")}
        run("conformance", [node, driver, source, out / "oracle.json", out / "conformance.json"],
            extra_env=coverage_env)
        receipt["conformance"] = json.loads((out / "conformance.json").read_text())
        receipt["negativeControls"] = []
        for name, directory, relative, expected_error in mutations(source, out / "mutants"):
            result = run("negative-" + name,
                [node, driver, directory, out / "oracle.json", out / (name + ".json")], expected=None)
            if result.returncode == 0 or ("CONFORMANCE:" + expected_error) not in result.stdout + result.stderr:
                raise RuntimeError("negative control did not fail semantically: " + name)
            receipt["negativeControls"].append({"name": name, "mutatedFile": relative,
                "preimageSha256": sha(source / relative), "mutantSha256": sha(directory / relative),
                "exitCode": result.returncode, "observedFailure": expected_error})
        tests = manifest["publicTests"]
        if not tests:
            raise RuntimeError("public service / HTTP conformance is required")
        run("public-entry-conformance",
            [node, "--test", "--test-reporter=tap", "--test-timeout=10000", *[source / rel for rel in tests]],
            cwd=source, extra_env=coverage_env)
        receipt["publicTests"] = {rel: sha(source / rel) for rel in tests}
        shadow = out / "mutants/public_service_shadow"
        shutil.copytree(source, shadow)
        reintroduce_shadow(shadow)
        shadow_result = run("negative-public-service-shadow", [node, "--test", "--test-reporter=tap",
            "--test-timeout=10000", shadow / tests[0]], expected=None, cwd=shadow)
        shadow_log = shadow_result.stdout + shadow_result.stderr
        shadow_evidence = public_shadow_evidence(shadow_result.returncode, shadow_log)
        if shadow_evidence is None:
            raise RuntimeError("public service shadow was not rejected by the intended live-REAP assertion")
        relative = "packages/agent-router/src/index.js"
        receipt["negativeControls"].append({"name": "public_service_shadow", "mutatedFile": relative,
            "preimageSha256": sha(source / relative), "mutantSha256": sha(shadow / relative),
            "exitCode": shadow_result.returncode, "observedFailure": "live-REAP guard assertion",
            "semanticEvidence": shadow_evidence})
        loaded = {}
        for coverage in (out / "coverage").glob("*.json"):
            for entry in json.loads(coverage.read_text())["result"]:
                if not entry["url"].startswith("file:"):
                    continue
                path = Path(unquote(urlparse(entry["url"]).path)).resolve()
                if not path.is_relative_to(source):
                    raise RuntimeError("loaded file outside isolated input closure: " + str(path))
                if path.is_relative_to(source):
                    rel = str(path.relative_to(source))
                    loaded[rel] = sha(path)
                    if rel not in inputs or loaded[rel] != inputs[rel]["sha256"]:
                        raise RuntimeError("loaded code is not a bound snapshot input: " + rel)
        if not loaded:
            raise RuntimeError("empty actual runtime module coverage")
        receipt["loadedCode"] = loaded
        check_unchanged(inputs)
        if formal_inventory != [str(p.relative_to(HERE)) for p in proof_inputs(HERE)]:
            raise RuntimeError("proof/verifier input inventory changed")
        for rel, original in inputs.items():
            if not rel.startswith("tool:") and sha(source / rel) != original["sha256"]:
                raise RuntimeError("snapshot input changed during verification: " + rel)
        receipt["gitStatusAtEnd"] = run("git-status-end", ["git", "status", "--porcelain"], cwd=ROOT).stdout
        receipt["sourceHeadAtEnd"] = run("source-head-end", ["git", "rev-parse", "HEAD"], cwd=ROOT).stdout.strip()
        receipt["inputIntegrity"] = "all original and snapshot inputs unchanged before/after"
        receipt["status"] = "PASS"
    except Exception as error:
        receipt["status"], receipt["failure"] = "FAIL", str(error)
        raise
    finally:
        receipt["finishedUtc"] = datetime.now(timezone.utc).isoformat()
        (out / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
        print(json.dumps({"status": receipt["status"], "receipt": str(out / "receipt.json"),
                          "failure": receipt.get("failure")}), flush=True)

if __name__ == "__main__":
    main()
