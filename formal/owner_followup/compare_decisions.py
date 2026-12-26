"""Compare execution with the already audited Owner follow-up model."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from verify import REPOSITORY, ROOT, VERSION, hashes, read_layout


# A finite refinement check. Keep the model inputs separate from the JS wire
# fixtures. The four bits denote submission, requested, pending reconciliation,
# and an independently located Owner return, in that order.
DECISION_CASES = """
import DecisionAdmission
open OwnerFollowupDisposition OwnerDecision

def initial : CaseRef := ⟨1, 2, 3, 4, 5, 5⟩
def accepted : CaseRef := { initial with stateVersion := 6 }
def route : Snapshot := ⟨initial, ⟨2, 7⟩, true, true, false⟩
def ready : ActionInput :=
  ⟨.managed, .ownerPending, true, false, 1, 2, true, .personalDecision, true,
   .none, ⟨false, false, false, false, false⟩, false, false, true, true, false⟩
def valid : Attempt := ⟨initial, some route.decision, some route, ready, false, false⟩

def row (name : String) (a : Attempt) (witness : Evidence := .serviceRead accepted .humanRequired)
    (record : Option Responsibility := none) : IO Unit := do
  let sent := (prepare a).isSome
  let evidence := if sent then witness else Evidence.withheld
  let expected := if evidence = .serviceRead accepted .humanRequired then accepted else initial
  let result := observe expected record evidence
  let bit := fun (v : Bool) => if v then "1" else "0"
  let returned := match result with | .owner _ => true | _ => false
  IO.println (name ++ " " ++ bit sent ++ bit (result == .requested) ++
    bit (result == .reconcileOriginal) ++ bit returned)

def main : IO Unit := do
  row "valid" valid
  row "changedRevision" { valid with current := some {route with decision := ⟨3, 7⟩} }
  row "changedDigest" { valid with current := some {route with decision := ⟨2, 8⟩} }
  row "changedVisit" { valid with current := some {route with ref := {initial with visit := 9}} }
  row "emptyEvidence" { valid with current := some {route with referencesPresent := false} }
  row "missingBlocker" { valid with current := some {route with knownEvidenceGap := true} }
  row "recipient" { valid with gate := {ready with dispositionRefValid := false} }
  row "withdrawn" { valid with gate := {ready with recipientActive := false} }
  row "timer" { valid with gate := {ready with now := 2} }
  row "technical" { valid with gate := {ready with classification := .technical} }
  row "gap" { valid with gate := {ready with gapPresent := true} } .withheld
    (some ⟨initial, 2, [9], none, .reconcile⟩)
  row "refused" valid .rejected
  row "ack" valid .acknowledged
  -- A read not bound to this actor is no evidence about the submitted command.
  row "wrongRead" valid .unknown
"""


def check_decisions(lean: str, work: Path, env: dict) -> dict:
    (work / "Examples.lean").write_text(DECISION_CASES)
    model = subprocess.run(
        [lean, "-DwarningAsError=true", "--run", "Examples.lean"],
        cwd=work, env=env, text=True, capture_output=True, timeout=60)
    if model.returncode:
        raise RuntimeError(model.stdout + model.stderr)
    lines = model.stdout.splitlines()
    expected = dict(line.split() for line in lines)
    runner = REPOSITORY / "packages/production-runtime/test/fixtures/owner-decision.js"
    observed = json.loads(subprocess.run(
        ["node", str(runner)], cwd=work, check=True, text=True, capture_output=True, timeout=90).stdout)
    if len(expected) != len(lines) or len(expected) != 14 or expected != observed:
        raise ValueError(f"Owner decision mismatch: Lean={expected}, runner={observed}")
    return observed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lean", default="lean")
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    prior = json.loads((args.out / "verification.json").read_bytes())
    manifest, modules, sources = read_layout()
    context = [REPOSITORY / path for path in manifest["implementation_context"]]

    def check_bytes():
        if (prior["source_sha256"] != hashes(sources, ROOT)
                or prior["implementation_context_sha256"] != hashes(context, REPOSITORY)):
            raise ValueError("Rerun the Owner proof audit for the current inputs")

    check_bytes()
    lean = str(Path(shutil.which(args.lean) or args.lean).resolve())
    if subprocess.check_output([lean, "--short-version"], text=True).strip() != VERSION:
        raise ValueError("Unexpected Lean version")
    with tempfile.TemporaryDirectory(prefix="owner-compare-") as temp:
        work = Path(temp)
        env = dict(PATH=os.environ["PATH"], LEAN_PATH=temp, HOME=temp, LANG="C.UTF-8")
        for module in modules:
            shutil.copyfile(ROOT / (module + ".lean"), work / (module + ".lean"))
            subprocess.run([lean, "-DwarningAsError=true", "-o", module + ".olean", module + ".lean"],
                           check=True, cwd=work, env=env, timeout=90)
        rows = check_decisions(lean, work, env)
    check_bytes()
    (args.out / "decisions.json").write_text(json.dumps({"owner_decision_rows": rows}, indent=2))
    print(f"Owner decision rows verified: {len(rows)}")


if __name__ == "__main__":
    main()
