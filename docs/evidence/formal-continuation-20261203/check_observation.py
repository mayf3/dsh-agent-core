"""Recompute the recovery-observation proofs and compare their witnesses to B."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
FOUNDATIONS = HERE.parent / "repository-foundations-20261202"
B = "372d5896d130812ec265e7097b62c63f55d4c536"
LEAN = ["lean", "+leanprover/lean4:v4.19.0", "-DwarningAsError=true"]
NODE_VERSION = "v25.6.1"


def run(argv, cwd=REPO, env=None):
    completed = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=90)
    if completed.returncode:
        raise RuntimeError(f"{argv} failed ({completed.returncode})\n{completed.stdout}\n{completed.stderr}")
    return completed.stdout.strip()


def node_binary():
    configured = os.environ.get("CORE_COMPOSITION_NODE")
    candidates = [Path(configured)] if configured else [Path(p) / "node" for p in os.get_exec_path()]
    for candidate in candidates:
        if candidate.is_file() and run([candidate, "--version"]) == NODE_VERSION:
            return candidate.resolve()
    raise ValueError(f"Set CORE_COMPOSITION_NODE to Node {NODE_VERSION}")


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def prove(work):
    proof = HERE / "Observation.lean"
    shutil.copy(FOUNDATIONS / "composition/Ingress.lean", work)
    shutil.copy(proof, work)
    env = {**os.environ, "LEAN_PATH": str(work)}
    run([*LEAN, "-o", "Ingress.olean", "Ingress.lean"], work, env)
    output = run([*LEAN, "Observation.lean"], work, env)
    pattern = r"^'RecoveryObservation\.(\w+)' (does not depend on any axioms|depends on axioms: \[([^\]]*)\])$"
    axioms = {name: names.split(", ") if names else []
              for name, _, names in re.findall(pattern, output, re.M)}
    declared = re.findall(r"^theorem (\w+)\b", proof.read_text(), re.M)
    if set(declared) != set(axioms) or len(declared) != len(axioms) or not declared:
        raise ValueError(f"Incomplete declaration audit: {declared}, {axioms}")
    if any(set(names) - {"propext", "Quot.sound", "Classical.choice"} for names in axioms.values()):
        raise ValueError(f"Unexpected proof dependency: {axioms}")
    vectors = [line.split("|", 1) for line in output.splitlines() if "|" in line]
    rows = dict(vectors)
    required = {"W2", "W3", "default", "overflow", "returned", "unknownWithHandle", "unknownWithoutHandle"}
    if len(vectors) != len(required) or set(rows) != required:
        raise ValueError(f"Incomplete or duplicate Lean witness: {vectors}")
    return axioms, rows


def observe(node, work):
    src = "packages/notification-ingress/src"
    env = {k: os.environ[k] for k in ("HOME", "PATH", "TMPDIR", "LANG", "USER") if k in os.environ}
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "archive", B, "packages"], cwd=REPO, check=True, stdout=archive)
        archive.seek(0)
        subprocess.run(["tar", "-xf", "-", "-C", work], stdin=archive, check=True)
    data = work / "data"
    data.mkdir()
    harness = FOUNDATIONS / "composition/observe.mjs"
    crash = json.loads(run([node, harness, work, data], work, env))
    records = {}
    for window in ("W2", "W3"):
        store = json.loads((data / window / "store.json").read_text())
        records[window] = store["records"]["fixture"]["req_fixture"]
    if records["W2"] != records["W3"]:
        raise AssertionError("The full reopened records distinguish the two crash fixtures")
    record = records["W2"]
    if record["state"] != "outcome_unknown":
        raise AssertionError(record)
    rows = {name: crash["rows"][name].replace("/", "|") for name in records}
    deadline_harness = FOUNDATIONS / "notification-deadline/replay.mjs"
    deadline = json.loads(run([node, "--no-warnings", deadline_harness, REPO], work, env))
    if (deadline["revision"], deadline["node"]) != (B, NODE_VERSION):
        raise ValueError("Deadline harness ran at an unexpected coordinate")
    for name, case in deadline["observations"].items():
        outcomes = {"delivered": "true", "outcome_unknown": "false"}
        rows[name] = f'{case["first_http_status"]}|{case["router_calls"]}|{outcomes[case["response"]]}'
    workflow_harness = HERE / "workflow-observe.mjs"
    workflow = json.loads(run([node, workflow_harness, work], work, env))
    for name, case in workflow.items():
        rows[name] = "|".join([case["action"], case["event"], case["handle"] or "none",
                               str(case["router_returned_normally"]).lower()])
    return rows, {
        "full_reopened_record_equal": True,
        "reopened_record": record,
        "router_count_source": "independent fixture Router-entry journal",
        "notification_source_tree": run(["git", "rev-parse", f"{B}:{src}"]),
        "workflow_observations": workflow,
        "packages_tree": run(["git", "rev-parse", f"{B}:packages"]),
        "input_sha256": {str(p.relative_to(REPO)): sha(p) for p in (
            HERE / "Observation.lean", FOUNDATIONS / "composition/Ingress.lean", harness, deadline_harness,
            workflow_harness, Path(__file__).resolve())},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="Replace the local receipt after all checks pass")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="recovery-observation-") as temp:
        work = Path(temp)
        axioms, predicted = prove(work)
        actual, evidence = observe(node_binary(), work)
    if predicted != actual:
        raise ValueError(f"Lean witness / implementation disagreement: {predicted} / {actual}")
    result = {"implementation_revision": B, "lean_version": run([*LEAN[:2], "--version"]),
              "node": NODE_VERSION, "axioms_by_theorem": axioms, "matched_vectors": actual, **evidence}
    receipt = HERE / "observation.json"
    if args.write:
        receipt.write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")
    elif result != json.loads(receipt.read_text()):
        raise ValueError("Observation receipt differs from fresh results")
    print(f"{len(axioms)} named proofs, {len(actual)} matched observations, full W2/W3 record equality")


if __name__ == "__main__":
    main()
