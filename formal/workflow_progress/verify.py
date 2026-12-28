"""Verify the lifecycle, the review decision, and native observations. Python 3.12+."""
from pathlib import Path
import argparse
import hashlib
import json
import os
import re
import subprocess

HERE = Path(__file__).resolve().parent
LEAN = os.getenv("LEAN") or os.getenv("LEAN_BIN") or "lean"
ALLOWED = {"propext", "Classical.choice", "Quot.sound"}
MODELS = {
    "Interval": ("ConfirmationInterval", "lockedNow stableBudget previousStops forward noCrossing resumedNext".split()),
    "Projection": ("Projection", "indistinguishable recoveredOrigins noBackfillLeft noBackfillRight preserveAdmission reservationAlone".split()),
    "Witness": ("Witness", "exactOrigin copiedOrigin replay bound wrongMessage".split()),
    "Restart": ("WorkflowRestart", """exactSlot missingKey positiveOnly cannotResend
        sufficientAndNecessary afterLoss settledRecovers nativeProof conservation idempotent
        atMostOnce eventual noHeadBlock boundedSelection retains fromPrefix boundaryClears eligibleSurvives
        noFallback originalFirst noLabel""".split()),
    "Receipts": ("WorkflowReceipts", """allRoutes retained versionConflict usable
        binds nonIssuing confirmIff retrySame laterPass noRedelivery malformed yieldTurn consistent withdrawn lostAfterAdmission sameOwner""".split()),
    "Lifecycle": ("WorkflowProgress", """noReplacement sibling acceptance_iff staleArtifact
        decreases unknownFence resumedNeedsCase spendOnce monotone paid budget cannotReplenish
        cannotReuse observationLoop service_cost serviceBound reworkTrace reworkResult""".split()),
    "Review": ("WorkflowReview", """noAutomatic renewed capRequired noReadAuthority fenced
        unknownPreserved cutoff changed noAttemptChange lostConfirmation noDuplicate
        notificationCap clockIsInsufficient reachable restartKey durable afterLoss bodyConflict roomRequired
        proofOfAdmission admissionIsSeparate validResponse
        authorized oldReceipt oldActivation resolvedDuringWake validSources
        triggerAuthority kickRequired
        resolvedBeforeRouting lookupLost localWriteConflict confirmedCuts deliveryCuts
        pinnedPolicy availablePolicy priorReader exhaustedHistory prospectiveRead""".split())
}


def require(ok, why):
    if not ok:
        raise ValueError(why)


def compile_lean(src, rejected=False):
    p = subprocess.run([LEAN, "--stdin"], input=src, encoding="utf-8",
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
    if rejected:
        # Reaching a theorem and failing a proof is different from breaking the parser.
        require(p.returncode == 1 and "error:" in p.stdout and not re.search(
            r"unexpected token|unexpected identifier|unknown (?:identifier|constant)|failed to open|not a function|invalid field|failed to synthesize",
            p.stdout), "mutation did not challenge a proof: " + p.stdout[:420])
    else:
        require(p.returncode == 0 and "sorry" not in p.stdout and "warning:" not in p.stdout,
                "Lean verification failed: " + p.stdout[:600])
    return p.stdout


def audit(out, expected):
    rows = {}
    for line in out.splitlines():
        m = re.fullmatch(r"'([\w.]+)' (?:does not depend on any axioms|depends on axioms: \[([^\]]*)\])", line)
        require(m is not None and m[1] not in rows, "invalid audit line " + line[:100])
        deps = m[2].split(", ") if m[2] else []
        require(set(deps) <= ALLOWED, "unexpected axiom for " + m[1])
        rows[m[1]] = deps
    require(list(rows) == expected, "incomplete or reordered audit")
    return rows


def prove(file, src):
    ns, inventory = MODELS[file]
    names = [ns + "." + n for n in inventory]
    require(re.findall(r"^theorem (\w+)", src, re.M) == inventory, "unexpected theorem inventory")
    require(not re.search(r"\b(sorry|admit|axiom|unsafe|native_decide|extern|implemented_by|run_tac)\b", src),
            "unexpected declaration")
    return audit(compile_lean(src + "".join("#print axioms " + n + "\n" for n in names)), names)


# Mutate one implementation expression, leave the statement and proof
# intact and demand that Lean reject *that exact proof*, not just the file.
MUTANTS = {
    "Interval": [
        ("&& allowed origin.epoch locked", "&& allowed origin.epoch origin", "lockedNow"),
        ("sameRevision && allowed", "true && allowed", "lockedNow"),
        ("prior.all (allowed origin.epoch)", "true", "previousStops"),
        *((g, "true", "lockedNow") for g in ("s.epoch == e", "s.running", "s.continues", "s.ready")),
        *((g, "true", "stableBudget") for g in ("p.managed == q.managed", "p.cap == q.cap", "p.actor == q.actor")),
        ("epoch := s.epoch + 1, running := false", "epoch := s.epoch, running := false", "noCrossing"),
        ("epoch := s.epoch + 1, running := true", "epoch := s.epoch + 1, running := false", "resumedNext"),
    ],
    "Projection": [
        ("decide (x.view.key = k)", "true", "recoveredOrigins"),
        ("decide (x.tag = some o)", "true", "noBackfillLeft"),
        ("positive k o a &&", "true &&", "reservationAlone"),
        ("&& positive k o b", "&& true", "noBackfillRight"),
        ("decide (a.view = b.view)", "true", "recoveredOrigins"),
        ("!x.view.conflict", "true", "recoveredOrigins"),
        ("((x.view.receipt.getD 0) != 0)", "true", "reservationAlone"),
        ("(x.view.state == 1 || x.view.state == 2)", "true", "recoveredOrigins"),
        ("x.view.state == 1", "false", "preserveAdmission"),
        ("x.view.state == 2", "false", "preserveAdmission"),
    ],
    "Witness": [
        ("then (some ⟨opts,call.body⟩,none)", "then (some ⟨opts+1,call.body⟩,none)", "bound"),
        ("some ⟨opts,call.body⟩,none", "some ⟨opts,call.body⟩,book", "replay"),
        ("s.request turn s.message s.sidecar", "s.request turn 0 s.sidecar", "wrongMessage"),
        ("mark = some args then", "True then", "exactOrigin"),
        ("mark = some args then ⟨args.body,some (tag args.body turn)⟩", "mark = some args then ⟨args.body,some (tag args.body (turn+1))⟩", "bound"),
        ("if book = some call then", "if book.isSome then", "copiedOrigin"),
        ("book = some call then", "book = some {call with requestRef := 11} then", "copiedOrigin"),
        ("if mark = some args then", "if mark.isSome then", "exactOrigin"),
    ],
    "Restart": [
        ("current && !held", "current && true", "noFallback"),
        ("held || opening", "held || !opening", "originalFirst"),
        ("direct || admittedKey k (authenticated n)", "direct || n.pending", "noLabel"),
        ("| .recheck => p", "| .recheck => none", "retains"),
        ("| .boundary => none", "| .boundary => p", "boundaryClears"),
        ("| .eligible a rev => some (a, rev)", "| .eligible a rev => some (a, rev+1)", "fromPrefix"),
        ("| .eligible a rev => some (a, rev)", "| .eligible _ _ => none", "eligibleSurvives"),
        ("decide (a.slot = r.slot)", "true", "exactSlot"),
        ("r.event == r.version", "true", "exactSlot"),
        ("r.version == a.before + 1", "true", "exactSlot"),
        ("| _ => false", "| _ => true", "positiveOnly"),
        ("decide (s.owner1 = some s.pinned)", "true", "sufficientAndNecessary"),
        ("decide (s.owner2 = some s.pinned)", "true", "sufficientAndNecessary"),
        ("decide (s.owner3 = some s.pinned)", "true", "sufficientAndNecessary"),
        ("decide (s.pinned.publicFacts = r)", "true", "sufficientAndNecessary"),
        ("&& s.compareAndSwap", "&& true", "sufficientAndNecessary"),
        ("n.byHandle = some w ∧", "True ∧", "nativeProof"),
        ("n.sameTurn ∧", "True ∧", "nativeProof"),
        ("n.message ∧", "True ∧", "nativeProof"),
        ("∧ ¬n.negative then", "∧ True then", "nativeProof"),
        ("| .restart | .hold => l", "| .restart | .hold => { l with effects := 1 }", "conservation"),
        ("if l.recorded.isSome then", "if false then", "idempotent"),
        ("| .restart | .hold => l", "| .restart | .hold => { l with recorded := none }", "atMostOnce"),
        ("def advance (rank budget : Nat) := rank - budget", "def advance (rank budget : Nat) := rank - 0 * budget", "noHeadBlock"),
    ],
    "Receipts": [
        ("visible r c.routed", "true", "withdrawn"),
        ("visible r c.sealed", "true", "lostAfterAdmission"),
        ("allowRoute r e c &&", "false &&", "sameOwner"),
        *((guard, "true", "consistent") for guard in
          ("v.knownShape", "v.ownerProjection", "!v.authorityGap", "!v.closure", "v.followupOwner == some r.owner")),
        ("| none => (none, now + delay * 2)", "| none => (none, now)", "yieldTurn"),
        ("s.version ≤ 9007199254740991", "True", "malformed"),
        (".autoRecovery => sample s", ".autoRecovery => none", "allRoutes"),
        ("s.liveActivation = true ∧", "", "allRoutes"),
        ("s.version ≤ 9007199254740991", "True", "allRoutes"),
        ("then some s.version else none", "then some s.version else some 1", "retained"),
        ("d with observed := some now", "d with observed := some now, baseline := some now", "retained"),
        ("d.before = some v", "True", "versionConflict"),
        ("issued && r.attempt == i", "issued", "binds"),
        ("&& r.version == b + 1", "", "binds"),
        ("then .notify r else .defer", "then .notify r else .issue", "nonIssuing"),
        *((g, "true", "confirmIff") for g in ("e.current", "e.sameTarget", "e.detail == some r",
                                          "e.router == some r", "e.finalCheck")),
        ("then .confirmed r else p", "then .confirmed r else .initial r.attempt r.version", "retrySame"),
        ("| .confirmed _ => .defer", "| .confirmed _ => .issue", "noRedelivery"),
    ],
    "Lifecycle": [
        ("∧ b j = none", "", "noReplacement"),
        ("j = k ∧", "True ∧", "sibling"),
        ("r.ticket = key p s ∧", "True ∧", "acceptance_iff"),
        ("s.artifact = some r.artifact ∧", "True ∧", "acceptance_iff"),
        ("p.signer = r.signer then", "True then", "acceptance_iff"),
        ("back then s.returns - 1", "back then s.returns", "decreases"),
        ("s.grants.erase k", "s.grants", "spendOnce"),
        ("s.automatic - 1", "s.automatic", "paid"),
        ("ready : s.phase = .ready", "ready : s.phase = .uncertain", "unknownFence"),
        ("s.resumed = false))", "True))", "resumedNeedsCase"),
        ("| .acquire | .consume _ | .move .. | .approve _ => True",
         "| .observe | .acquire | .consume _ | .move .. | .approve _ => True", "service_cost"),
    ],
    "Review": [
        ("resumed then .freshCase", "resumed then .verifyRetry", "noAutomatic"),
        ("e.periodicConsumer &&", "true &&", "noReadAuthority"),
        ("e.generation == e.cap &&", "e.generation <= e.cap &&", "cutoff"),
        ("e.originalVersion == e.sampleVersion", "true", "changed"),
        ("!e.notified &&", "true &&", "notificationCap"),
        ("accepts s x && x.admitted", "accepts s x", "lostConfirmation"),
        ("revision := s.revision + 1", "revision := s.revision", "noDuplicate"),
        ("s.queued + 1⟩", "s.queued⟩", "durable"),
        ("if current && free", "if current", "roomRequired"),
        ("if x.attempt = id", "if True", "bodyConflict"),
        ("then .retained else", "then .newCase else", "afterLoss"),
        ("r with consumerEpoch", "r with attempt := r.attempt+1, consumerEpoch", "restartKey"),
        ("c.issued && c.bound", "true && c.bound", "proofOfAdmission"),
        ("c.sampled == c.returned", "true", "proofOfAdmission"),
        ("wakeable c && c.admitted", "wakeable c", "proofOfAdmission"),
        ("s.version == s.atSend", "true", "oldActivation"),
        ("s.exactCap && s.active", "s.active", "authorized"),
        ("s.final == s.receipt.returned", "true", "resolvedDuringWake"),
        ("s.receipt.original == s.version", "true", "oldReceipt"),
        ("!delegated && match", "true && match", "triggerAuthority"),
        ("| .boot periodic => periodic", "| .boot periodic => true", "kickRequired"),
        ("d.ownerResolved &&", "true &&", "resolvedBeforeRouting"),
        ("d.stillEligible &&", "true &&", "resolvedBeforeRouting"),
        ("d.afterLookup == d.service.receipt.returned", "true", "lookupLost"),
        ("d.expectedRevision == d.lockedRevision", "true", "localWriteConflict"),
        ("mayRoute d && canRecord d.service", "mayRoute d", "confirmedCuts"),
        ("prior.isSome && prior != found", "false", "pinnedPolicy"),
        ("| .existing => .historical", "| .existing => .prospective", "exhaustedHistory"),
        ("n ≥ max u m", "n > max u m", "exhaustedHistory"),
        ("n ≥ max u m", "n ≥ min u m", "prospectiveRead"),
        ("| .ineligible => .skip", "| .ineligible => .prospective", "exhaustedHistory"),
        *((g, "true", "fenced") for g in ("e.current", "e.identity", "e.actor", "e.due", "e.unlocked", "e.sameRevision")),
    ]
}


def challenge(src, row):
    old, new, name = row
    mutated = src.replace(old, new, 1)
    require(mutated != src, f"mutation target missing for {name}")
    block = re.search(r"(?ms)^theorem " + name + r"\b.*?(?=\n\n|\Z)", mutated)
    require(block and block[0] in src, f"target statement changed for {name}")
    start = mutated.count("\n", 0, block.start()) + 1
    last = start + block[0].count("\n")
    out = compile_lean(mutated, rejected=True)
    lines = [int(x) for x in re.findall(r"^<stdin>:(\d+):\d+: error:", out, re.M)]
    require(any(start <= n <= last for n in lines), f"mutation survived {name} ({old}): {out[:250]}")
    return name


def compare(expected, actual):
    require(isinstance(actual, dict) and actual == expected, "Lean and native decision vectors differ")


def oracle(src, receipts, restart):
    out = compile_lean(src + "\n#eval WorkflowReview.outcomes\n#eval WorkflowReview.decisions\n")
    bits, duties = out.split("\n", 1)
    expected = dict(outcomes=json.loads(bits), decisions=json.loads(duties))
    require(expected["outcomes"] == "1" + "0" * 4095 and len(expected["decisions"]) == 16,
            "incomplete observations")
    data = compile_lean(receipts + "\n#eval WorkflowReceipts.versionSamples.map (fun n => n.getD 0)\n"
                        "#eval WorkflowReceipts.routes\n")
    samples, routes = data.strip().rsplit("\n", 1)
    expected.update(samples=json.loads(samples), routes=json.loads(routes))
    require(len(expected["samples"]) == 1280 and sum(bool(v) for v in expected["samples"]) == 3
            and expected["routes"] == "1" + "0" * 1023, "incomplete receipt vectors")
    expected["admissions"] = json.loads(compile_lean(restart + "\n#eval WorkflowRestart.oracle\n"))
    bits = expected["admissions"]
    require(len(bits) == 256 and set(bits) == {"0", "1"} and
            [n for n, bit in enumerate(bits) if bit == "1"] == [16, 32], "incomplete admission vectors")
    return expected


def negative_control(fn, *args):
    try:
        fn(*args)
    except ValueError:
        return
    raise ValueError("invalid evidence was accepted")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--models-only", action="store_true")
    args = parser.parse_args()
    sources = {k: (HERE / (k + ".lean")).read_text(encoding="utf8") for k in MODELS}
    report = {k: {"proofs": prove(k, s),
                  "sha256": hashlib.sha256(s.encode()).hexdigest(),
                  "challenged": [challenge(s, row) for row in MUTANTS[k]]}
              for k, s in sources.items()}
    unexpected = compile_lean("axiom unexpected : False\ntheorem untrusted : False := unexpected\n"
                              "#print axioms untrusted\n")
    negative_control(audit, unexpected, ["untrusted"])
    expected = oracle(sources["Review"], sources["Receipts"], sources["Restart"])
    negative_control(compare, expected, {**expected, "outcomes": "0" * 4096})
    negative_control(compare, expected, {**expected, "decisions": expected["decisions"][:-1]})
    negative_control(compare, expected, {**expected, "routes": "1" * 1024})
    negative_control(compare, expected, {**expected, "samples": [0] * 1280})
    negative_control(compare, expected, {**expected, "admissions": "0" * 256})
    report["native"] = None
    if not args.models_only:
        root = HERE.parent.parent
        pkg = Path("packages/workflow-execution")
        driver = pkg / "test/observation-cas/review/matrix.mjs"
        actual = subprocess.check_output(["node", driver], cwd=root, encoding="utf8", timeout=60)
        compare(expected, json.loads(actual))
        report["native"] = dict(
            vectors=4096, decisions=16, samples=1280, routes=1024, admissions=256,
            digest=hashlib.sha256(actual.encode()).hexdigest(),
            inputs={str(f): hashlib.sha256((root / f).read_bytes()).hexdigest()
                    for f in [driver, driver.with_name("receipts.mjs"), driver.with_name("mounted-fixture.mjs"),
                              driver.parent / "restart/native.mjs",
                              Path("packages/agent-router/src/conversation/delivery-witness.js"),
                              Path("packages/agent-router/src/conversation/message-origin.js"),
                              Path("packages/agent-router/src/conversation/routes.js"),
                              Path("packages/agent-router/src/ingress-delivery.js"),
                              Path("packages/agent-router/src/process/rpc-channel.js"),
                              Path("packages/agent-router/src/process/turn-execution.js"),
                              Path("packages/agent-router/src/reconciliation/durable-file.js"),
                              Path("packages/agent-router/src/reconciliation/query.js"),
                              Path("packages/agent-router/src/reconciliation/state-machine.js"),
                              Path("packages/agent-router/src/reconciliation/store.js"),
                              Path("packages/broker/src/transport/execution-receipt.js"),
                              Path("packages/production-runtime/src/compose.js"),
                              Path("packages/production-runtime/src/identity/capability-runtime.js"),
                              Path("packages/production-runtime/src/workflow/capability-runtime.js"),
                              Path("packages/workflow-execution/src/admission-control.js"),
                              Path("packages/workflow-execution/src/recovery/restart/admission.js"),
                              Path("packages/workflow-execution/src/recovery/restart/confirmation.js"),
                              Path("packages/workflow-execution/src/recovery/restart/origin.js"),
                              Path("packages/workflow-execution/src/recovery/restart/rotation.js"),
                              pkg / "src/recovery/case-confirmation.js", pkg / "src/recovery/readback.js",
                              pkg / "src/recovery/readback-ledger.js", pkg / "src/judgment.js",
                              pkg / "src/recovery/review.js",
                              pkg / "src/recovery/review-consumer.js", pkg / "src/recovery/handoff.js", pkg / "src/engine.js",
                              pkg / "src/terminal-attempt-operations.js", pkg / "src/ledger-records.js",
                              pkg / "src/ledger-admission.js", pkg / "src/recovery/admission-evidence.js",
                              pkg / "src/owner-assistance-resume-engine.js", pkg / "src/recovery/operation.js",
                              Path("packages/broker/src/transport/command-key.js"),
                              Path("packages/broker/src/transport/http.js"),
                              Path("packages/production-runtime/src/workflow-execution-runtime.js"),
                              Path("packages/production-runtime/src/workflow/owner-assistance-followup.js")]})
    print(json.dumps(report, sort_keys=True))


if __name__ == "__main__":
    main()
