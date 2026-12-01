"""Fresh code-only verification snapshot and before/after input integrity."""
from pathlib import Path
import hashlib
import json
import os
import shutil
from runtime import ROOTS, materialize, sha

def proof_inputs(formal):
    return sorted(p for p in formal.rglob("*") if p.is_file()
        and not ({"evidence", "__pycache__"} & set(p.relative_to(formal).parts))
        and p.suffix not in {".olean", ".ilean", ".pyc"})

def resolve_tool(value):
    text = str(value)
    found = shutil.which(text)
    path = Path(found if found else text).expanduser().absolute()
    if not path.is_file() or not os.access(path, os.X_OK):
        raise ValueError("executable tool unavailable: " + text)
    return path

def copy_input(source, target, inputs, logical):
    data = source.read_bytes()
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    inputs[logical] = {"path": str(source.resolve()),
        "sha256": hashlib.sha256(data).hexdigest()}

def check_unchanged(inputs):
    for logical, record in inputs.items():
        path = Path(record["path"])
        if not path.is_file() or sha(path) != record["sha256"]:
            raise ValueError("verification input changed during run: " + logical)

def copy_dependencies(source_root, target_root, packages, inputs):
    copied = {}
    for name, version in packages.items():
        if source_root is None or not (source_root / name / "package.json").is_file():
            raise ValueError("missing dependency " + name + "; install dependencies or pass --dependency-root")
        source = (source_root / name).resolve()
        metadata = json.loads((source / "package.json").read_text())
        if metadata.get("name") != name or metadata.get("version") != version:
            raise ValueError("dependency package identity/version mismatch: " + name)
        files = []
        for path in sorted(source.rglob("*")):
            relative = path.relative_to(source)
            if "node_modules" in relative.parts or ".git" in relative.parts or not path.is_file():
                continue
            logical = "node_modules/" + name + "/" + str(relative)
            copy_input(path, target_root / name / relative, inputs, logical)
            files.append(logical)
        copied[name] = {"version": version, "files": files,
            "declaredDependencies": metadata.get("dependencies", {}),
            "packageJsonSha256": sha(source / "package.json")}
    return copied

def prepare(root, formal, destination, manifest, dependency_root):
    inputs = {}
    seeds = list(ROOTS) + manifest["publicTests"] + manifest.get("publicInputs", [])
    seeds += [rel for rel in manifest["sources"] if rel.startswith("packages/") and rel.endswith((".js", ".mjs"))]
    closure = materialize(root, destination, roots=seeds)
    for relative, digest in closure.items():
        inputs[relative] = {"path": str((root / relative).resolve()), "sha256": digest}
    extra = ["package.json"] + list(manifest["sources"])
    extra += [str(Path(*Path(rel).parts[:2]) / "package.json") for rel in closure if rel.startswith("packages/")]
    for relative in sorted(set(extra)):
        source = root / relative
        if source.is_file():
            copy_input(source, destination / relative, inputs, relative)
    for source in proof_inputs(formal):
        relative = str(source.relative_to(root))
        copy_input(source, destination / relative, inputs, relative)
    if dependency_root is None:
        candidates = [root / "node_modules", root / "packages/agent-router/node_modules",
                      root / "packages/product-api/node_modules"]
        dependency_root = next((p for p in candidates
            if all((p / name / "package.json").is_file() for name in manifest["externalPackages"])), None)
    deps = copy_dependencies(dependency_root, destination / "node_modules",
                             manifest["externalPackages"], inputs)
    check_unchanged(inputs)
    return inputs, deps
