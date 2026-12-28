"""Check the evidence algebra, counterfactuals and native admission traces."""
from itertools import product
import json
import os
from pathlib import Path
import re
import subprocess
import sys

source = Path(__file__).with_name("Outcome.lean").read_text(encoding="utf-8")
names = ["blockedBefore", "evidenceForRetry", "accepted", "lost", "noRetroactiveCredit",
         "noBurn", "noRefund", "authority", "preservesDebt", "preservesFence",
         "requiresBinding", "independentWitness", "debtIndependent", "checkOnly",
         "exhaustedCannotLaunch", "oneRequestPerPass", "neverReopen", "once", "controls"]
lean = os.environ.get("LEAN", "lean")


def need(ok, why):
    if not ok:
        raise ValueError(why)


def check(code, bad=False):
    p = subprocess.run([lean, "--stdin", "-DwarningAsError=true"], input=code, text=True,
                       capture_output=True, timeout=40)
    need((p.returncode != 0) == bad and not p.stderr, p.stdout + p.stderr)
    return p.stdout.splitlines()


def axioms():
    need(re.findall(r"^theorem (\w+)", source, re.M) == names, "theorem inventory")
    lines = check(source + "".join(f"#print axioms ExecutionOutcome.{n}\n" for n in names))
    need(len(lines) == len(names), lines)
    for name, row in zip(names, lines):
        need(row in [f"'ExecutionOutcome.{name}' depends on axioms: [propext]",
                     f"'ExecutionOutcome.{name}' does not depend on any axioms"], row)


def mutations():
    probes = [
        ("e.exactIdentity = false", "False", "classify ⟨.dispatched,false,true,true,.signedCommit,false,0⟩ = .unknown"),
        ("e.phase = .beforePlan", "True", "classify ⟨.afterPlan,true,false,false,.absent,true,0⟩ = .unknown"),
        ("¬e.executionObserved", "True", "classify ⟨.beforePlan,true,true,false,.absent,true,1⟩ = .unknown"),
        ("e.effect = .provenZero", "True", "classify ⟨.dispatched,true,true,true,.unknown,true,1⟩ = .unknown"),
        ("e.exactTerminal ∧ e.effect = .provenZero", "True ∧ e.effect = .provenZero",
         "classify ⟨.dispatched,false,true,false,.provenZero,true,1⟩ = .unknown"),
        ("e.remaining = 0", "False", "classify ⟨.dispatched,false,true,true,.provenZero,true,0⟩ = .exhausted"),
        ("c.canonical && c.preflight", "true && c.preflight", "send ⟨false,true,true,true⟩ = false"),
        ("c.preflight &&", "true &&", "charged 2 ⟨true,false,true,true⟩ = 2"),
        ("&& c.locked", "&& true", "charged 2 ⟨true,true,false,true⟩ = 2"),
        ("&& c.finalCheck", "&& true", "send ⟨true,true,true,false⟩ = false"),
        ("if plan c then", "if send c then", "charged 2 ⟨true,true,true,false⟩ = 3"),
        (".escalate => true", ".escalate => routeClear rs available",
         "keep .readback true [⟨true,true,true⟩] false = true"),
        (".escalate => true", ".escalate => routeClear rs available",
         "keep .escalate true [⟨true,true,true⟩] false = true"),
        ("prior && match", "prior || match", "keep .readback false [] true = false"),
        ("!r.codex && !r.plugin", "!r.plugin", "keep .launch true [⟨true,false,false⟩] true = false"),
        ("&& r.bound", "&& true", "keep .launch true [⟨true,true,false⟩] true = false"),
        ("rs.all coherent", "rs.any coherent",
         "keep .launch true [⟨false,false,false⟩,⟨true,false,false⟩] true = false"),
        ("available || rs.any", "available && rs.any",
         "keep .launch true [⟨false,false,false⟩] false = true"),
        ("available || rs.any", "!available || rs.any", "keep .launch true [⟨true,true,true⟩] false = false"),
        ("c.preflight || d.hint", "c.preflight && d.hint",
         "handoff ⟨true,true,true,true,3,some 3,false,false⟩ ⟨true,false,true,true⟩ = true"),
        ("d.exactReplay &&", "true &&",
         "handoff ⟨true,false,true,true,3,some 3,false,false⟩ ⟨true,false,true,true⟩ = false"),
        ("d.stale &&", "true &&",
         "handoff ⟨true,true,false,true,3,some 3,false,false⟩ ⟨true,false,true,true⟩ = false"),
        ("d.custody &&", "true &&",
         "handoff ⟨true,true,true,false,3,some 3,false,false⟩ ⟨true,false,true,true⟩ = false"),
        ("| none => false", "| none => true",
         "handoff ⟨true,true,true,true,3,none,false,false⟩ ⟨true,false,true,true⟩ = false"),
        ("k ≤ d.generation", "k ≥ d.generation",
         "handoff ⟨true,true,true,true,2,some 3,false,false⟩ ⟨true,false,true,true⟩ = false"),
        ("!d.recorded", "true",
         "handoff ⟨true,true,true,true,3,some 3,true,false⟩ ⟨true,false,true,true⟩ = false"),
        ("!d.spent", "true",
         "handoff ⟨true,true,true,true,3,some 3,false,true⟩ ⟨true,false,true,true⟩ = false"),
        ("{ c with canonical", "{ c with preflight := inspect d c, canonical",
         "charged 3 (automatic ⟨true,true,true,true,3,some 4,false,false⟩ ⟨true,false,true,true⟩) = 3"),
        ("d.generation < k", "d.generation ≤ k",
         "send (automatic ⟨true,true,true,true,3,some 3,false,false⟩ ⟨true,true,true,true⟩) = false"),
        ("notices seen xs", "notices false xs", "notices false [.hold,.restart,.hold] = 1"),
    ]
    core = source[:source.index("theorem blockedBefore")] + source[source.index("structure Cut"):source.index("theorem noBurn")]
    core += source[source.index("inductive Use"):source.index("theorem preservesDebt")]
    core += source[source.index("structure Debt"):source.index("theorem debtIndependent")]
    core += source[source.index("inductive Event"):source.index("theorem neverReopen")]
    good = source + "\nopen ExecutionOutcome\n"
    bad = ""
    positions = []
    for i, (before, after, probe) in enumerate(probes):
        need(core.count(before) == 1, before)
        proof = f"example : {probe} := by decide\n"
        good += proof
        ns = f"Wrong{i}"
        bad += core.replace("namespace ExecutionOutcome", f"namespace {ns}").replace(before, after)
        positions.append(bad.count("\n") + 1)
        bad += proof + f"end {ns}\n"
    need(not check(good), "positive controls")
    log = check(bad, True)
    errors = [line for line in log if "error:" in line]
    rejects = [int(m[1]) for line in errors if (m := re.match(
        r"^<stdin>:(\d+):\d+: error: tactic 'decide' proved that the proposition", line))]
    need(rejects == positions and len(errors) == len(positions), errors)
    return len(probes)


def compare(path):
    # Assert recorded counts *against Lean*. No second Boolean implementation.
    keys = set(product([False, True], repeat=4))
    code = source + "\nopen ExecutionOutcome\n"
    for line in path.read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        key = tuple(row["cut"])
        need(all(type(x) is bool for x in key) and key in keys, "bad cut")
        keys.remove(key)
        for name in ["plans", "sends", "started"]:
            need(type(row[name]) is int and row[name] in [0, 1], "bad counter")
        terms = ",".join(str(x).lower() for x in key)
        code += (f"example : charged 0 ⟨{terms}⟩ = {row['plans']} ∧ "
                 f"(send ⟨{terms}⟩).toNat = {row['sends']} ∧ "
                 f"(send ⟨{terms}⟩).toNat = {row['started']} := by decide\n")
    need(not keys, "missing admission cuts")
    need(not check(code), "admission model mismatch")


if __name__ == "__main__":
    need(len(sys.argv) in (1, 2), "expected optional path to native cuts")
    axioms()
    rejected = mutations()
    if len(sys.argv) == 2:
        compare(Path(sys.argv[1]))
    print(json.dumps(dict(theorems=len(names), controls=rejected, cuts=16 if len(sys.argv) == 2 else 0)))
