#!/usr/bin/env python3
"""Check proof dependencies and replay synthetic native projections. No service access."""
import argparse
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
SOURCE = ROOT / "formal/chain_refinement/CoreRefinement.lean"
THEOREMS = ("forward", "restart", "simulation", "conserve", "finite_authorizations",
            "append_preserves_consumption", "generations", "exact_permit", "check_sound")
AXIOMS = {"propext", "Quot.sound", "Classical.choice"}

DRIVER = """
open Lean Chain.Core

def rounds : List Row := [.initial "p" 1, .start, .delivered "p" 1, .review,
  .resume "a" "p" "q" 2 2 4 4, .start, .delivered "q" 4, .review,
  .resume "b" "q" "r" 3 5 7 7, .start, .delivered "r" 7, .review]

def main : IO Unit := do
  let u := ["a","b","c"]
  let more := fun k => rounds ++ [.resume k "r" "s" 4 8 10 10]
  let good := (replay u blank (more "c")).any (fun t => t.consumed == u && t.generation == 4)
  unless good && (replay u blank (more "a")).isNone && (replay u blank (more "d")).isNone do
    throw (IO.userError "multi-case replay disagrees")
  let input ← (← IO.getStdin).getLine
  let cases ← IO.ofExcept (Json.parse input)
  let mut accepted := #[]
  for entry in ← IO.ofExcept cases.getArr? do
    let lane ← IO.ofExcept (entry.getObjVal? "lane")
    let sweeps ← IO.ofExcept (entry.getObjVal? "sweeps")
    accepted := accepted.push (Chain.Core.check lane sweeps)
  IO.println ("accepted=" ++ (toJson accepted).compress)
"""


def changed_wal(case, mutate):
    rows = [json.loads(line) for line in case["sweeps"]["wal"].splitlines()]
    mutate(rows)
    case["sweeps"]["wal"] = "".join(json.dumps(row) + "\n" for row in rows)


def adversarial(original):
    # Positive sample contains one readback between the original and the resume.
    mutations = {
        "baseline": (0, "preDeliveryWorkflowStateVersion", 2),
        "scope": (0, "ownerPrincipalId", "wrong"),
        "missing_fence": (1, "kind", "delivery_failed"),
        "request": (2, "requestId", "new"),
        "unknown": (3, "judgment", "settle_check_unavailable"),
        "read_generation": (4, "expectedGeneration", 2),
        "read_revision": (4, "expectedReadbackRevision", 1),
        "read_subject": (4, "agentId", "agt_other"),
        "read_failed": (4, "result", "unavailable"),
        "predecessor": (5, "previousAttemptId", "unknown"),
        "reused_generation": (5, "generation", 1),
        "jump_generation": (5, "generation", 3),
        "resume_reason": (5, "retryReason", "stale_no_progress"),
        "resume_version": (5, "preDeliveryWorkflowStateVersion", 5),
        "start_twice": (7, "kind", "delivery_started"),
        "delivered_version": (7, "workflowStateVersionAtDispatch", 9),
        "not_committed": (8, "verdict", "NEEDS_REVIEW"),
    }
    for name, (i, k, v) in mutations.items():
        case = deepcopy(original)
        changed_wal(case, lambda rows: rows[i].update({k: v}))
        if i == 5:
            for plan in (case["lane"]["coreLedger"][0], case["lane"]["export"]["plan"]):
                plan[k] = v
        yield name, case
    for key, value in [("requestEventSequence", 1), ("resolutionEventSequence", 2),
                       ("activationState", "STALE"), ("extra", None), ("lastAttemptId", "old"),
                       ("requesterPrincipalId", original["lane"]["wec"]["resolverPrincipalId"])]:
        case = deepcopy(original)
        lane = case["lane"]
        d = lane["wec"]
        # Mutate mirrors together. Equality of copies is insufficient.
        d[key] = value
        lane["export"]["plan"]["assistanceResume"] = d
        lane["coreLedger"][0]["assistanceResume"] = d
        lane["events"][1]["event_sequence"] = d["requestEventSequence"]
        lane["events"][3]["event_sequence"] = lane["link"]["resolutionEventSequence"] = d["resolutionEventSequence"]
        for cut in case["sweeps"]["history"]:
            projection = cut["snapshots"][d["nodeVisitId"]]
            if "assistanceResume" in projection:
                projection["assistanceResume"] = d
        changed_wal(case, lambda rows: rows[5].update(assistanceResume=d))
        yield "coordinated_" + key, case
    for name in ("truncated", "extra_wal", "probe", "misplaced_probe", "restart", "hole",
                 "stale_export", "spent", "wrong_case", "missing_key", "wrong_epoch", "lost_readback"):
        case = deepcopy(original)
        lane, sweeps = case["lane"], case["sweeps"]
        cuts = sweeps["history"]
        visit = lane["wec"]["nodeVisitId"]
        if name == "truncated":
            sweeps["wal"] = sweeps["wal"][:-1]
        elif name == "extra_wal":
            sweeps["wal"] += json.dumps(lane["export"]["plan"]) + "\n"
        elif name == "probe":
            sweeps["probes"][1]["state"] = "pending"
        elif name == "misplaced_probe":
            cuts[3]["through"] = cuts[4]["from"] = cuts[3]["from"]
        elif name == "restart":
            cuts[4]["purpose"] = "observe"
        elif name == "hole":
            cuts[1]["begin"] -= 1
        elif name == "stale_export":
            lane["export"]["original"]["generation"] = 2
        elif name == "spent":
            cuts[4]["snapshots"][visit]["consumedAssistanceCaseIds"] = []
        elif name == "wrong_case":
            lane["link"]["assistanceCaseId"] = lane["link"]["resolutionEventId"]
        elif name == "missing_key":
            del lane["wec"]["lastAttemptId"]
        elif name == "wrong_epoch":
            lane["resume"]["eligibilityEpoch"] = 2
        elif name == "lost_readback":
            del cuts[2]["snapshots"][visit]["readback"]
        yield name, case


def invoke(args, **kwargs):
    process = subprocess.run(args, text=True, timeout=120, stdout=subprocess.PIPE, **kwargs)
    if process.returncode:
        raise RuntimeError("verification command failed\n" + process.stdout[-1600:])
    return process.stdout


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lean", default="lean")
    parser.add_argument("--node", default="node")
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    positives = json.loads(invoke([args.node, str(HERE / "native.mjs")]))
    cases = {"ordinary": positives[0], "readback": positives[1], **dict(adversarial(positives[1]))}
    audits = "\n".join("#print axioms Chain.Core." + name for name in THEOREMS)
    with tempfile.TemporaryDirectory(prefix="core-replay-") as tmp:
        main_file = Path(tmp) / "Main.lean"
        main_file.write_text(SOURCE.read_text() + "\n" + audits + "\n" + DRIVER)
        result = invoke([args.lean, "-DwarningAsError=true", "--run", str(main_file)],
                        input=json.dumps(list(cases.values())) + "\n")
    if "sorryAx" in result:
        raise RuntimeError("incomplete proof")
    for theorem in THEOREMS:
        found = re.findall(r"'Chain\.Core\." + theorem + r"' (?:does not depend on any axioms|depends on axioms: \[([^\]]*)\])", result)
        if len(found) != 1 or any(a.strip() not in AXIOMS for a in found[0].split(",") if a):
            raise RuntimeError("unverified dependencies for " + theorem)
    observed = json.loads(result.split("accepted=")[-1])
    expected = [key in {"ordinary", "readback"} for key in cases]
    if observed != expected:
        raise RuntimeError("unexpected projections " + repr([
            k for k, v, e in zip(cases, observed, expected, strict=True) if e != v]))
    receipt = dict(subject="synthetic-owner-recovery", claim="native-cut-refinement-controls",
                   verdict="PROVEN", cut="fixed synthetic test inputs only", missing=[], conflicts=[],
                   witnessRefs={str(p.name): hashlib.sha256(p.read_bytes()).hexdigest() for p in
                                (SOURCE, HERE / "native.mjs", Path(__file__),
                                 ROOT / "packages/workflow-execution/src/ledger-events.js")},
                   toolchain=invoke([args.lean, "--version"]).strip(), node=invoke([args.node, "--version"]).strip(),
                   theorems=list(THEOREMS), observed=dict(zip(cases, observed, strict=True)))
    if args.out:
        args.out.mkdir(exist_ok=True, parents=True)
        (args.out / "projection.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print(f"PASS: {len(THEOREMS)} audited theorems, two native cuts, multi-case replay and {len(cases)-2} rejected mutations")


if __name__ == "__main__":
    main()
