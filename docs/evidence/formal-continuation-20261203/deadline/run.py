"""Run with python3.14 from any cwd. Print deterministic JSON; --check compares the saved receipt."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
B = "372d5896d130812ec265e7097b62c63f55d4c536"
PACKAGE = "packages/notification-ingress"
SPEC = "docs/specs/NOTIFICATION_INGRESS_SERVICE_AUTH_AND_IDEMPOTENCY_V1.md"
PREVIOUS = REPO / "docs/evidence/repository-foundations-20261202/notification-deadline"
SOURCE_HASHES = {
    "timers": "23e988eb60371fea0b5eb8a7aeb8a50665fea00483a9f6eb8f3742fe3c2c2b27",
    "internal_timers": "3b5e3c4fa7230bb688d9400c8726c52cdde346ff46f480a5847660c0f79d29d3",
}


def run(args, cwd, env=None):
    result = subprocess.run(args, cwd=cwd, env=env, capture_output=True, timeout=60)
    if result.returncode:
        raise RuntimeError(result.stdout.decode() + result.stderr.decode())
    return result.stdout


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise ValueError("Missing or ambiguous mutation target: " + old)
    return source.replace(old, new)


def verify():
    env = {k: os.environ[k] for k in ("HOME", "PATH", "TMPDIR", "LANG") if k in os.environ}
    nodes = ([Path(os.environ["NODE_2561"])] if "NODE_2561" in os.environ else
             [Path(folder) / "node" for folder in os.get_exec_path()])
    node = next((p for p in nodes if p.is_file() and run([p, "--version"], REPO, env).strip() == b"v25.6.1"), None)
    if node is None:
        raise RuntimeError("Set NODE_2561 to the exact Node v25.6.1 binary")
    lean = os.environ.get("LEAN_419") or run(["elan", "which", "lean"], REPO,
             {**env, "ELAN_TOOLCHAIN": "leanprover/lean4:v4.19.0"}).decode().strip()
    lean_version = run([lean, "--version"], REPO, env).decode().strip()
    if "version 4.19.0," not in lean_version:
        raise ValueError(lean_version)
    with tempfile.TemporaryDirectory(prefix="notification-deadline-math-") as tmp:
        work = Path(tmp)
        archive = run(["git", "archive", B, PACKAGE], REPO, env)
        subprocess.run(["tar", "-xf", "-", "-C", work], input=archive, check=True)
        model = HERE / "Deadline.lean"
        log = run([lean, "-DwarningAsError=true", "--run", model], work, env).decode().splitlines()
        axioms = [line for line in log if "axioms" in line]
        source = model.read_text()
        theorem_names = {line.split()[1] for line in source.splitlines() if line.startswith("theorem ")}
        audited = {line.split("'")[1].split(".")[-1] for line in axioms}
        if audited != theorem_names or len(audited) != 9:
            raise ValueError("Axiom audit omitted a declaration")
        if any(not line.endswith(("does not depend on any axioms", "depends on axioms: [propext]")) for line in axioms):
            raise ValueError(f"Unexpected axiom: {axioms}")
        delays = {k: int(v) for _, k, v in (l.split("|") for l in log if l.startswith("DELAY|"))}
        races = dict(l.split("|")[1:] for l in log if l.startswith("RACE|"))
        if len(delays) != 4 or len(races) != 24:
            raise ValueError("Changed matrix dimensions")

        def observe(directory):
            return json.loads(run([node, "--no-warnings", HERE / "observe.mjs", work, work / directory], work, env))

        clean = observe("baseline")
        forwards = {k: int(k.split("/")[0]) for k in races}
        if (clean["native"], clean["races"], clean["forwarded"]) != (delays, races, forwards):
            raise ValueError(f"Lean/Node/handler mismatch: {clean}")
        if clean["embedded_sources"] != SOURCE_HASHES or len(clean["warnings"]) != 1 or clean["warnings"][0][0] != "TimeoutOverflowWarning":
            raise ValueError("Pinned Node source/warning drift")

        previous = run([node, "--no-warnings", PREVIOUS / "replay.mjs", REPO], work, env)
        if previous != (PREVIOUS / "observation.json").read_bytes():
            raise ValueError("Earlier two-case native handler observation did not reproduce")

        target = work / PACKAGE / "src/deliver-handler.js"
        original = target.read_text()
        mutants = [
            ("clamp_forwarded_request", "auth.config.routerDeadlineMs)",
             "Math.min(auth.config.routerDeadlineMs, 2147483647))", "forwarded",
             {k for k in races if k.startswith("2147483648/")}),
            ("record_deadline_as_delivered", "resolveAttempt({ kind: 'deadline' })",
             "resolveAttempt({ kind: 'resolved', result: { accepted: true, sessionId: 'main' } })",
             "races", {k for k in races if k.endswith("/deadline-first")}),
        ]
        rejected = {}
        for name, old, new, field, want in mutants:
            target.write_text(replace_once(original, old, new))
            actual = observe(name)
            changed = {k for k in races if clean[field][k] != actual[field][k]}
            if changed != want:
                raise ValueError(f"Unexpected mutation result for {name}: {changed}")
            rejected[name] = {"changed_projection": field, "differing_cases": len(changed)}
        mutant_model = work / "Mutant.lean"
        mutant_model.write_text(replace_once(source, "def maxDelay : Nat := 2^31 - 1", "def maxDelay : Nat := 2^31"))
        proof_line = next(i for i, line in enumerate(source.splitlines(), 1) if line.startswith("theorem boundary_changes"))
        failed = subprocess.run([lean, "-DwarningAsError=true", mutant_model], cwd=work, env=env,
                                capture_output=True, timeout=60, text=True)
        if not failed.returncode or f"Mutant.lean:{proof_line}:" not in failed.stdout + failed.stderr:
            raise ValueError("Off-by-one mutation did not falsify boundary_changes")
        rejected["raise_inclusive_maximum"] = {"failed_theorem": "NotificationDeadline.boundary_changes"}
    paths = [SPEC, *[f"{PACKAGE}/src/{x}.js" for x in
             ("auth", "deliver-handler", "idempotency", "idempotency-persistence", "idempotency-record", "wire-response")]]
    return {
        "status": "PASS", "revision": B, "lean": lean_version, "node": "v25.6.1",
        "source_blobs": {p: run(["git", "rev-parse", f"{B}:{p}"], REPO).decode().strip() for p in paths},
        "model_sha256": sha256(source.encode()).hexdigest(), "observer_sha256": sha256((HERE / "observe.mjs").read_bytes()).hexdigest(),
        "embedded_node_source_sha256": SOURCE_HASHES, "axiom_audit": axioms, "native_delay_ms": delays,
        "native_warning": clean["warnings"], "controlled_races": races, "forwarded_parameter_matches": len(forwards),
        "replayed_native_handler_sha256": sha256(previous).hexdigest(), "rejected_mutants": rejected,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    opts = parser.parse_args()
    output = json.dumps(verify(), ensure_ascii=False, indent=2) + "\n"
    if opts.check and output.encode() != (HERE / "verification.json").read_bytes():
        raise SystemExit("Saved verification.json differs")
    print(output, end="")
