#!/usr/bin/env python3
"""WTI/1 conditional proofs and offline conformance. No service startup."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import tempfile

DRIVERS = Path(__file__).resolve().parent
REPO = DRIVERS.parents[2]
ROOT = REPO / "formal/workflow_trace"
REPORTS = REPO / "docs/reports/workflow-trace-wti1"
FILES = ROOT / "source-bindings.json"
AUDIT = "formal/owner_followup/verify.py"
PARTNERS = ("svc", "auth", "harness")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_digest(root, filename):
    path = root / filename
    require(path.resolve().is_relative_to(root) and not path.is_symlink(), "non-local input")
    return sha(path.read_bytes())


def git(folder, *args):
    return subprocess.check_output(["git", "--no-optional-locks", *args], cwd=folder, timeout=30)


def bind(m, args):
    sources = m["provenance"]["sources"]
    require(set(sources) == set(m["implementation"]) == {"core", *PARTNERS}, "source inventory")
    for file, digest in m["implementation"]["core"].items():
        require(file_digest(REPO, file) == digest, f"Core context drift: {file}")
    for file, digest in m["reports"].items():
        require(file_digest(REPORTS, file) == digest, f"evidence drift: {file}")
    checked = {"core": "WORKING_BYTES"}
    for repo in PARTNERS:
        folder = getattr(args, repo + "_root")
        if folder is None:
            checked[repo] = "RECORDED_COORDINATES_ONLY"
            continue
        rev = sources[repo]["commit"]
        require(re.fullmatch("[0-9a-f]{40}", rev), "bad commit")
        tree = git(folder, "rev-parse", rev + "^{tree}").decode().strip()
        require(tree == sources[repo]["tree"], "partner tree drift")
        for file, digest in m["implementation"][repo].items():
            buf = git(folder, "cat-file", "blob", rev + ":" + file)
            require(sha(buf) == digest, f"partner context drift: {repo} {file}")
        checked[repo] = "PINNED_GIT_BLOBS"
    return checked


def inventory(m, helpers):
    require(m["schema"] == "WTI1-CONDITIONAL-COMPOSITION/1", "schema")
    require(set(ROOT.glob("*.lean")) == {ROOT / (name + ".lean") for name in m["modules"]},
            "unregistered Lean source")
    names, built = [], {"Std"}
    for module, spec in m["modules"].items():
        require(re.fullmatch("[A-Z][A-Za-z0-9]*", module), "module identifier")
        source = helpers["without_comments"]((ROOT / (module + ".lean")).read_text())
        imports = re.findall(r"^import\s+(\S+)\s*$", source, re.M)
        require(imports == spec["imports"] and set(imports) <= built, "module order")
        require(re.findall(r"^namespace\s+(\S+)\s*$", source, re.M) == ["WTI"], "unexpected namespace")
        require(not re.search(r"\b(sorry|admit|axiom|native_decide|unsafe|partial|run_tac|run_elab|"
                              r"implemented_by|set_option|macro|elab|syntax|initialize|opaque|attribute)\b|"
                              r"^\s*#", source, re.M), "unapproved declaration")
        theorems = re.findall(r"^theorem\s+([A-Za-z][A-Za-z0-9_]*)\b", source, re.M)
        require(theorems and theorems == spec["theorems"], "theorem list")
        names.extend("WTI." + name for name in theorems)
        built.add(module)
    require(len(names) == len(set(names)) and "WTI.four_service_exactness" in names, "named goals")
    return names


def local_files():
    return {str(p.relative_to(REPO)): file_digest(REPO, p.relative_to(REPO)) for folder in (ROOT, DRIVERS)
            for p in sorted(folder.iterdir()) if p.is_file()}


def checked_command(binary, option, expected):
    resolved = shutil.which(binary)
    require(resolved is not None, f"missing tool {binary}")
    path = str(Path(resolved).resolve())
    actual = subprocess.check_output([path, option], text=True, timeout=30).strip()
    require(actual == expected, "toolchain " + actual)
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lean", default="lean")
    parser.add_argument("--node", default="node")
    parser.add_argument("--out", required=True, type=Path)
    for partner in PARTNERS:
        parser.add_argument("--" + partner + "-root", type=Path)
    args = parser.parse_args()
    before = local_files()
    m = json.loads(FILES.read_bytes())
    pins = bind(m, args)
    helpers = runpy.run_path(str(REPO / AUDIT))
    names = inventory(m, helpers)
    modules = list(m["modules"])
    require(m["toolchain"] == (ROOT / "lean-toolchain").read_text().strip() ==
            "leanprover/lean4:v4.19.0" and m["node"] == "26.7.0", "toolchain pin")
    binary = checked_command(args.lean, "--short-version", "4.19.0")
    node = checked_command(args.node, "--version", "v" + m["node"])
    with tempfile.TemporaryDirectory(prefix="wti1-proof-") as temp:
        work = Path(temp)
        env = {"PATH": os.environ["PATH"], "LEAN_PATH": temp, "HOME": temp, "LANG": "C.UTF-8"}

        def lean(*tail):
            result = subprocess.run([binary, "-DwarningAsError=true", *tail], cwd=work, env=env,
                                    capture_output=True, text=True, timeout=120)
            if result.returncode:
                raise RuntimeError(f"{tail} failed\n{result.stdout[:3200]}\n{result.stderr[:700]}")
            return result.stdout

        for module in modules:
            shutil.copyfile(ROOT / (module + ".lean"), work / (module + ".lean"))
            lean("-o", module + ".olean", module + ".lean")
        (work / "Audit.lean").write_text(helpers["audit_source"](modules, names))
        named, compiled = helpers["parse_audit"](lean("Audit.lean"), modules, names)
        compiled["schema"] = "WTI1-COMPILED-AUDIT/1"
        replay = runpy.run_path(str(DRIVERS / "replay.py"))
        results = replay["run"](work, REPORTS, m["provenance"], node, lean, env)
    require(before == local_files() and bind(m, args) == pins, "source change during verification")
    receipt = {
        "status": "PASS_CONDITIONAL_PROOFS_AND_BOUNDED_CHECKS",
        "schema": m["schema"], "inputs": before, "sourceChecks": pins,
        "contextFiles": {k: len(v) for k, v in m["implementation"].items()},
        "measured": m["provenance"], "toolchain": m["toolchain"], "node": m["node"],
        "namedTheorems": len(named), "modules": len(modules),
        "dependencies": sorted({v for deps in named.values() for v in deps}),
        "auditedDeclarations": len(compiled["declarations"]),
        "compilerExclusions": {k: len(compiled[k]) for k in ("excluded_unsafe", "excluded_partial")},
        "checks": results["checks"], "iterators": results["iterators"],
        "limitations": ["trusted local obligations", "bounded runtime comparisons",
                        "sanitized observations only", "no production or capacity qualification"],
    }
    args.out.mkdir(parents=True, exist_ok=True)
    for label, obj in [("named", named), ("compiled", compiled), ("paired", results), ("summary", receipt)]:
        (args.out / (label + ".json")).write_text(json.dumps(obj, sort_keys=True, indent=2) + "\n")
    print(receipt["status"], receipt["namedTheorems"], "named theorems", pins)


if __name__ == "__main__":
    main()
