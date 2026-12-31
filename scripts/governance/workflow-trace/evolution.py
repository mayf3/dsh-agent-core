"""Offline closure check and differential replay for the WTI/1 reader."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[3]
MODEL = "formal/workflow_trace_evolution/Evolution.lean"
CI = ".github/workflows/formal-proofs.yml"
BASE = "formal/workflow_trace/source-bindings.json"
SCRIPTS = "scripts/governance/workflow-trace"
NAMES = """walk_iff exact_cut unique_delivery release_revoked stale_after_insert
changed_value same_prefix every_partition stale_reader repartition repeated_session common_omission""".split()
PROBES = """
open TraceEvolution
def flags (n : Nat) : Premises :=
  ⟨n.testBit 0, n.testBit 1, n.testBit 2, n.testBit 3, n.testBit 4⟩
def alphabet : Tape := [(0,0),(0,1),(1,0)]
def tapes : List Tape := [[]] ++ alphabet.map (fun x => [x]) ++
  alphabet.flatMap (fun x => alphabet.map (fun y => [x,y]))
#eval IO.println (String.mk ((List.range 32).flatMap fun i =>
  tapes.flatMap fun x => tapes.map fun y =>
    if accepts (flags i) x y then '1' else '0'))
"""


def need(value, message):
    if not value:
        raise ValueError(message)


def run(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True, timeout=120).strip()


def inventory():
    # Derive membership from tracked paths, never from the lock itself.
    paths = run("git", "ls-files", "-z").split("\0")
    roots = ("packages/execution-history/src/workflow-trace", "packages/execution-history/test/workflow-trace",
             "examples/workflow-trace/", "packages/production-runtime/src/workflow/trace",
             "packages/broker/src/capabilities/workflow/trace", "packages/workflow-execution/src/ledger",
             "formal/workflow_trace_evolution/", SCRIPTS+"/")
    selected = {p for p in paths if p.startswith(roots)}
    selected.update([CI, "packages/workflow-execution/src/engine.js", "packages/workflow-execution/src/ledger-events.js",
                     MODEL, SCRIPTS+"/evolution.py", SCRIPTS+"/evolution.mjs",
                     "packages/execution-history/src/workflow-trace-validation/conservation.js",
                     "packages/execution-history/test/workflow-trace-reader/evolution.test.js"])
    result = {}
    for path in sorted(selected):
        item = ROOT / path
        need(item.resolve() == item and item.is_file(), "missing or redirected WTI surface "+path)
        result[path] = hashlib.sha256(item.read_bytes()).hexdigest()
    return result


def compare(actual, pins):
    # Keep removed paths visible even after disappearance from Git.
    for name in set(actual) | set(pins):
        need(actual.get(name) == pins.get(name), "unreviewed trace surface "+name)


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--lean", required=True)
    args.add_argument("--node", required=True)
    cfg = args.parse_args()
    actual = inventory()
    pins = json.loads((ROOT/BASE).read_bytes())["evolution"]
    compare(actual, pins)
    # A check that never fails must not certify itself.
    for mutation in [dict(actual, unclassified="unknown"), {k:v for k,v in actual.items() if k != MODEL},
                     {**actual, CI:"skipped"}]:
        try:
            compare(mutation, pins)
        except ValueError:
            continue
        raise RuntimeError("undetected change")
    need("version 4.19.0," in run(cfg.lean, "--version"), "Lean version")
    need(run(cfg.node, "--version") == "v26.7.0", "Node version")
    with tempfile.TemporaryDirectory() as work:
        probe = Path(work)/"Probe.lean"
        reports = "".join("\n#print axioms TraceEvolution."+n for n in NAMES)
        probe.write_text((ROOT/MODEL).read_text()+reports+"\n"+PROBES)
        lines = run(cfg.lean, probe).splitlines()
    bits = lines.pop()
    need(len(bits) == 5408 and bits.count("1") == 8, "unexpected bounded Lean domain")
    for name in NAMES:
        matching = [s for s in lines if "'TraceEvolution."+name+"'" in s]
        need(len(matching) == 1, "declaration "+name)
        report = matching[0]
        if "does not depend on any axioms" not in report:
            deps = report.partition("depends on axioms: [")[2].rstrip("]").split(", ")
            need(set(deps) <= {"propext", "Classical.choice", "Quot.sound"}, "unexpected axiom "+name)
    need(len(lines) == len(NAMES), "Lean diagnostics")
    need(run(cfg.node, SCRIPTS+"/evolution.mjs") == bits, "JS tape mismatch")
    tests = sorted((ROOT/"packages/execution-history/test/workflow-trace-reader").glob("*.test.js"))
    tap = run(cfg.node, "--test", "--test-reporter=tap", *tests, "examples/workflow-trace/fault-evidence.test.mjs")
    for tag in ["fail", "skipped", "cancelled", "todo"]:
        need("# "+tag+" 0" in tap.splitlines(), "incomplete reader tests")
    need(any(t.startswith("# pass ") and int(t.split()[-1]) >= 30 for t in tap.splitlines()), "missing tests")
    compare(inventory(), pins)
    print("WTI evolution", len(actual), "inputs", len(NAMES), "declarations", len(bits), "cases",
          next(t for t in tap.splitlines() if t.startswith("# pass ")))


if __name__ == "__main__":
    main()
