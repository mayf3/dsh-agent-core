"""Compile DSH specializations against the exact shared proof and replay the DSH observer."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
DSH = HERE.parents[2]
SOURCE = "4c42d07804a3f417b9ea82486130b0ba8760b201"
PRIMITIVES = "a85d641a112a5de413fb7a28d7ba351835d1955f"
FROZEN = Path("docs/evidence/formal-continuation-20261203")
INGRESS = Path("docs/evidence/repository-foundations-20261202/composition/Ingress.lean")
SHARED_THEOREMS = [
    "PrimitiveCore.Abstraction.collision_forces_abstention",
    "PrimitiveCore.Abstraction.collision_prevents_query_factorization",
    "PrimitiveCore.Abstraction.fiberConstant_iff_factorsThrough",
    "PrimitiveCore.FiniteObservation.known_sound_on_covered_fiber",
]


def run(argv, cwd, env=None):
    proc = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=300)
    if proc.returncode:
        raise RuntimeError(f"{argv} failed ({proc.returncode})\n{proc.stdout}\n{proc.stderr}")
    return proc.stdout.strip()


def checkout(source, revision, target):
    run(["git", "clone", "--quiet", "--shared", "--no-checkout", str(source), str(target)], target.parent)
    run(["git", "checkout", "--quiet", "--detach", revision], target)
    if run(["git", "rev-parse", "HEAD"], target) != revision:
        raise ValueError(f"Unexpected checkout in {target}")


def digest(file):
    return sha256(file.read_bytes()).hexdigest()


def expected_vectors(observation):
    rows = observation["matched_vectors"]
    counts = {}
    for w in ("W2", "W3"):
        phase, count = rows[w].split("|")
        if phase != "outcome_unknown":
            raise ValueError(f"{w} no longer exhibits the shared durable phase")
        counts[w] = int(count)
    truths = {name: count > 0 for name, count in counts.items()}

    def classify(values):
        distinct = set(values)
        if not distinct:
            return "noMatch"
        if len(distinct) > 1:
            return "conflict"
        return "known/" + str(distinct.pop()).lower()

    expected = {"EMPTY": classify([]), "W2": classify([truths["W2"]]), "W2+W3": classify(truths.values())}
    for name in counts:
        expected[name + "+journal"] = classify(truths[w] for w in counts if counts[w] == counts[name])
    return expected


def verify(upstream, tmp):
    prim, dsh = tmp / "prim", tmp / "dsh"
    checkout(upstream, PRIMITIVES, prim)
    checkout(DSH, SOURCE, dsh)
    run([sys.executable, "-B", str(FROZEN / "check_observation.py")], dsh)
    observation = dsh / FROZEN / "observation.json"
    expected = expected_vectors(json.loads(observation.read_text()))

    env = dict(os.environ, ELAN_TOOLCHAIN="leanprover/lean4:v4.19.0")
    lean = Path(run(["elan", "which", "lean"], prim, env))
    run([sys.executable, "tools/verify_lean.py", "--domain", "meta", "--bin-dir", lean.parent,
         "--output", tmp / "meta.json"], prim, env)
    audit = json.loads((tmp / "meta.json").read_text())
    if audit["status"] != "PASS_CONDITIONAL_MODEL_PROOFS" or not audit["input_hashes_match_before_after"]:
        raise ValueError("Fresh PrimitiveCore proof audit failed")
    for source, hashed in audit["source_sha256"].items():
        pinned = subprocess.check_output(["git", "show", f"{PRIMITIVES}:{source}"], cwd=prim)
        if sha256(pinned).hexdigest() != hashed:
            raise ValueError(f"Audited input differs from Git at {source}")
    for name in SHARED_THEOREMS:
        declaration = audit["compiled_declarations"][name]
        if declaration["kind"] != "theorem" or declaration["axioms"] != audit["theorem_axioms"][name]:
            raise ValueError(f"Missing compiled theorem in the shared proof receipt: {name}")

    env["LEAN_PATH"] = os.pathsep.join([str(tmp), str(prim / ".lake/build/lib/lean")])
    proof = HERE / "ConsumeObservation.lean"
    for path in (dsh / INGRESS, dsh / FROZEN / "Observation.lean", proof):
        shutil.copyfile(path, tmp / path.name)
        output = run([lean, "-DwarningAsError=true", "-o", path.stem + ".olean", path.name], tmp, env)
    lines = [line.split("|", 1) for line in output.splitlines() if "|" in line]
    if dict(lines) != expected or len(lines) != len(expected):
        raise ValueError(f"Upstream reader and local witness differ: {lines} vs {expected}")
    theorem_names = re.findall(r"^theorem (\w+)", proof.read_text(), re.M)
    pattern = r"^'DshRecoveryConsumer\.(\w+)' (does not depend on any axioms|depends on axioms: \[([^\]]*)\])$"
    audits = {name: deps.split(", ") if deps else [] for name, _, deps in re.findall(pattern, output, re.M)}
    if not theorem_names or set(audits) != set(theorem_names) or any(
        set(deps) - {"propext", "Classical.choice", "Quot.sound"} for deps in audits.values()
    ):
        raise ValueError(f"Invalid declaration audit: {audits}")

    # A different, already certified theorem cannot discharge this caller's typed obligation.
    wrong = proof.read_text().replace("collision_forces_abstention sound w2", "collision_prevents_query_factorization sound w2")
    if wrong == proof.read_text():
        raise ValueError("The negative control did not modify the consumer")
    (tmp / "WrongTheorem.lean").write_text(wrong)
    bad = subprocess.run([lean, "WrongTheorem.lean"], cwd=tmp, env=env, capture_output=True, text=True, timeout=90)
    if bad.returncode == 0 or "type mismatch" not in (bad.stdout + bad.stderr).lower():
        raise ValueError(f"Wrong-theorem control did not fail at the typed consumer: {bad.stdout} {bad.stderr}")
    return {"dsh_evidence_revision": SOURCE, "primitives_revision": PRIMITIVES,
            "matched_vectors": expected, "observation_sha256": digest(observation),
            "consumer_source_sha256": digest(proof), "consumer_theorem_axioms": audits,
            "upstream_compiled_theorems": {n: audit["compiled_declarations"][n] for n in SHARED_THEOREMS},
            "upstream_audited_input_count": len(audit["source_sha256"]),
            "wrong_theorem_typecheck": "REJECTED", "scope": "research consumer; production adoption OPEN"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--primitives", type=Path, default=DSH.parent / "primitives")
    parser.add_argument("--record", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="consume-recovery-") as tmp:
        report = verify(args.primitives.resolve(), Path(tmp).resolve())
    target = HERE / "receipt.json"
    if args.record:
        target.write_text(json.dumps(report, sort_keys=True, indent=2) + "\n")
    elif report != json.loads(target.read_text()):
        raise ValueError("Fresh consumer result differs from the archived receipt")
    print(f'{len(report["consumer_theorem_axioms"])} DSH theorems; {len(report["matched_vectors"])} '
          'matched outputs; wrong shared theorem rejected')


if __name__ == "__main__":
    main()
