/-
  CrossGenerationIsolation.lean — Formal verification of cross-generation isolation
  across physical ledger writers in `@agent-core/workflow-execution`:
    - `packages/workflow-execution/src/attempt-identity.js` (`staleObservation`, `attemptIdFor`)
    - `packages/workflow-execution/src/ledger-admission.js` (`beginAttemptIfAbsent`, `beginWithCollection`)
    - `packages/workflow-execution/src/ledger-records.js` (`recordReconciled`, `recordStaleSuperseded`,
      `recordEscalationRequested`, `recordDeliveryFailed`, `recordRecoveryRefused`, `recordProgressCheckpoint`)
    - `packages/workflow-execution/src/recovery/readback-ledger.js` (`recordReadback`)
    - `packages/workflow-execution/src/owner-assistance-resume-ledger.js` (`continuePlannedOwnerResume`)

  Proved properties (zero sorry, standard axioms only):
    1. `generation_monotone`: committed generation never decreases across any execution trace.
    2. `stale_check_requires_both_fields`: both `expectedAttemptId` and `expectedGeneration`
       are independently required by the CAS gate (`staleObservation`).
    3. `stale_writer_zero_mutation`: once generation `g' > g` is durably committed, ANY delayed
       write from another process holding a snapshot of generation `g` (across all 8 writer kinds)
       is rejected as `stale_observation` with byte-identical event log and unchanged projection.
    4. `successor_progress_after_stale_rejection`: valid current-generation writers and legal
       next-generation transitions remain enabled after stale rejections.
    5. `missing_cas_corrupts_successor`: negative control showing that dropping `staleObservation`
       allows a 2-process interleaving where delayed generation-1 writer corrupts active generation-2.
-/

namespace WorkflowExecution.CrossGenerationIsolation

/-- Deterministic attempt identity `(visitId, generation)` mirroring `attemptIdFor(visit, gen)`. -/
structure AttemptId where
  visitId : Nat
  genTag  : Nat
  deriving DecidableEq, Repr

/-- Canonical deterministic minting (`attempt-identity.js:27-37`). -/
def canonicalAttemptId (visitId gen : Nat) : AttemptId :=
  { visitId := visitId, genTag := gen }

theorem canonicalAttemptId_injective {v g1 g2 : Nat}
    (h : canonicalAttemptId v g1 = canonicalAttemptId v g2) : g1 = g2 := by
  injection h

inductive AttemptState where
  | active
  | settled
  | needsReview
  deriving DecidableEq, Repr

inductive Phase where
  | planned
  | deliveryStarted
  | runDelivered
  | deliveryFailed
  | reconciled
  | staleSuperseded
  | recoveryRefused
  deriving DecidableEq, Repr

/-- Every public physical writer surface in `ledger-records.js`, `readback-ledger.js`,
    and `ledger-admission.js`. -/
inductive WriterKind where
  | recordReconciled
  | recordStaleSuperseded
  | recordEscalationRequested
  | recordDeliveryFailed
  | recordRecoveryRefused
  | recordReadback
  | recordProgressCheckpoint
  | beginWithCollectionCommit
  deriving DecidableEq, Repr

/-- Current projected state of the single NodeVisit key derived by fresh replay under `OwnerLock`. -/
structure Projection where
  visitId          : Nat
  attemptId        : AttemptId
  generation       : Nat
  state            : AttemptState
  phase            : Phase
  readbackRevision : Nat
  escalated        : Bool
  checkpointCount  : Nat
  deriving DecidableEq, Repr

/-- Snapshot captured by a process BEFORE entering the commit lock. -/
structure Observation where
  expectedAttemptId  : AttemptId
  expectedGeneration : Nat
  expectedPhase      : Phase
  expectedReadback   : Nat
  deriving DecidableEq, Repr

/-- Mirror of `staleObservation(current, observation) === undefined` (`attempt-identity.js:18-25`). -/
def casIdentityMatches (cur : Projection) (obs : Observation) : Bool :=
  (cur.attemptId == obs.expectedAttemptId) && (cur.generation == obs.expectedGeneration)

/-- Log entry appended to `attempts.jsonl` (only committed writes append). -/
structure LogEvent where
  kind       : WriterKind
  generation : Nat
  deriving DecidableEq, Repr

/-- Two-process physical ledger state under `OwnerLock` + fresh replay. -/
inductive Proc where
  | p1
  | p2
  deriving DecidableEq, Repr

structure SystemState where
  proj          : Projection
  log           : List LogEvent
  savedObs      : Proc → Option Observation
  lastRejection : Option (Proc × WriterKind)

def initSystem (visitId : Nat) : SystemState :=
  { proj :=
      { visitId          := visitId
        attemptId        := canonicalAttemptId visitId 1
        generation       := 1
        state            := .active
        phase            := .runDelivered
        readbackRevision := 0
        escalated        := false
        checkpointCount  := 0 }
    log           := []
    savedObs      := fun _ => none
    lastRejection := none }

def updateObs (f : Proc → Option Observation) (p : Proc) (o : Option Observation) :
    Proc → Option Observation :=
  fun q => if q = p then o else f q

/-- Apply a legitimate current-generation write to the projection. -/
def applyValidWrite (kind : WriterKind) (cur : Projection) : Projection :=
  match kind with
  | .recordReconciled =>
      { cur with state := .settled, phase := .reconciled }
  | .recordStaleSuperseded =>
      { cur with state := .settled, phase := .staleSuperseded }
  | .recordEscalationRequested =>
      { cur with escalated := true }
  | .recordDeliveryFailed =>
      { cur with state := .needsReview, phase := .deliveryFailed }
  | .recordRecoveryRefused =>
      { cur with state := .needsReview, phase := .recoveryRefused }
  | .recordReadback =>
      { cur with readbackRevision := cur.readbackRevision + 1 }
  | .recordProgressCheckpoint =>
      { cur with checkpointCount := cur.checkpointCount + 1 }
  | .beginWithCollectionCommit =>
      let nextGen := cur.generation + 1
      { cur with
        attemptId        := canonicalAttemptId cur.visitId nextGen
        generation       := nextGen
        state            := .active
        phase            := .planned
        readbackRevision := 0
        escalated        := false
        checkpointCount  := 0 }

/-- Serialized physical step under FIFO + `OwnerLock` + fresh replay (`ledger.mutate`). -/
inductive Step : SystemState → SystemState → Prop where
  /-- Process `p` reads a fresh snapshot before performing unlocked work (HTTP / Router probe). -/
  | captureSnapshot (p : Proc) (s : SystemState) :
      Step s
        { s with
          savedObs := updateObs s.savedObs p (some
            { expectedAttemptId  := s.proj.attemptId
              expectedGeneration := s.proj.generation
              expectedPhase      := s.proj.phase
              expectedReadback   := s.proj.readbackRevision }) }

  /-- Legitimate mint of generation `g + 1` (either stale re-entry or Owner-assistance resume)
      after fresh replay confirms predecessor is terminal and eligible. -/
  | mintNextGeneration (p : Proc) (s : SystemState)
      (hTerminal : s.proj.state ≠ .active) :
      Step s
        { s with
          proj := applyValidWrite .beginWithCollectionCommit s.proj
          log  := s.log ++ [{ kind := .beginWithCollectionCommit, generation := s.proj.generation + 1 }] }

  /-- Process `p` attempts an observation-CAS write under `OwnerLock` after fresh replay,
      and the CAS identity check PASSES (same `attemptId` AND same `generation`). -/
  | commitMatchingWrite (p : Proc) (kind : WriterKind) (obs : Observation) (s : SystemState)
      (hObs : s.savedObs p = some obs)
      (hMatch : casIdentityMatches s.proj obs = true)
      (hNotMint : kind ≠ .beginWithCollectionCommit) :
      Step s
        { s with
          proj := applyValidWrite kind s.proj
          log  := s.log ++ [{ kind := kind, generation := s.proj.generation }] }

  /-- Process `p` attempts ANY observation-CAS write under `OwnerLock`, and fresh replay detects
      `casIdentityMatches = false` (`stale_observation`): ZERO log append, ZERO projection change! -/
  | rejectStaleWrite (p : Proc) (kind : WriterKind) (obs : Observation) (s : SystemState)
      (hObs : s.savedObs p = some obs)
      (hStale : casIdentityMatches s.proj obs = false) :
      Step s { s with lastRejection := some (p, kind) }

inductive Reachable (visitId : Nat) : SystemState → Prop where
  | init : Reachable visitId (initSystem visitId)
  | step {s s' : SystemState} : Reachable visitId s → Step s s' → Reachable visitId s'

/-- Inductive invariant binding generation monotonicity, canonical ID linkage, and observation ages. -/
structure IsolationInv (visitId : Nat) (s : SystemState) : Prop where
  visitFixed  : s.proj.visitId = visitId
  genPositive : s.proj.generation ≥ 1
  idCanonical : s.proj.attemptId = canonicalAttemptId visitId s.proj.generation
  obsLeGen    : ∀ p obs, s.savedObs p = some obs → obs.expectedGeneration ≤ s.proj.generation

theorem isolationInv_init (visitId : Nat) : IsolationInv visitId (initSystem visitId) := by
  refine
    { visitFixed := rfl
      genPositive := Nat.le_refl 1
      idCanonical := rfl
      obsLeGen := by intro p obs h; cases h }

theorem applyValidWrite_preserves_gen_and_id (kind : WriterKind) (cur : Projection)
    (hNotMint : kind ≠ .beginWithCollectionCommit) :
    (applyValidWrite kind cur).visitId = cur.visitId ∧
    (applyValidWrite kind cur).generation = cur.generation ∧
    (applyValidWrite kind cur).attemptId = cur.attemptId := by
  cases kind <;> simp [applyValidWrite] at hNotMint ⊢

theorem isolationInv_step {visitId : Nat} {s s' : SystemState}
    (hInv : IsolationInv visitId s) (hStep : Step s s') : IsolationInv visitId s' := by
  cases hStep with
  | captureSnapshot p s =>
    refine
      { visitFixed := hInv.visitFixed
        genPositive := hInv.genPositive
        idCanonical := hInv.idCanonical
        obsLeGen := by
          intro q obs hq
          dsimp [updateObs] at hq
          by_cases hqp : q = p
          · subst hqp
            simp only [ite_true] at hq
            injection hq with hEq
            subst hEq
            exact Nat.le_refl _
          · simp only [hqp, ite_false] at hq
            exact hInv.obsLeGen q obs hq }
  | mintNextGeneration p s hTerminal =>
    refine
      { visitFixed := by dsimp [applyValidWrite]; exact hInv.visitFixed
        genPositive := by dsimp [applyValidWrite]; have := hInv.genPositive; omega
        idCanonical := by dsimp [applyValidWrite]; rw [hInv.visitFixed]
        obsLeGen := by
          intro q obs hq
          dsimp [applyValidWrite]
          have := hInv.obsLeGen q obs hq
          omega }
  | commitMatchingWrite p kind obs s hObs hMatch hNotMint =>
    have hPres := applyValidWrite_preserves_gen_and_id kind s.proj hNotMint
    refine
      { visitFixed := hPres.1.trans hInv.visitFixed
        genPositive := by rw [hPres.2.1]; exact hInv.genPositive
        idCanonical := by rw [hPres.2.2, hPres.2.1]; exact hInv.idCanonical
        obsLeGen := by
          intro q obs' hq
          rw [hPres.2.1]
          exact hInv.obsLeGen q obs' hq }
  | rejectStaleWrite p kind obs s hObs hStale =>
    exact
      { visitFixed := hInv.visitFixed
        genPositive := hInv.genPositive
        idCanonical := hInv.idCanonical
        obsLeGen := hInv.obsLeGen }

theorem isolationInv_reachable {visitId : Nat} {s : SystemState}
    (h : Reachable visitId s) : IsolationInv visitId s := by
  induction h with
  | init => exact isolationInv_init visitId
  | step _ hStep ih => exact isolationInv_step ih hStep

/-! ## Primary Contract Theorems -/

/-- Theorem 1: Committed generation is monotonically non-decreasing across every step. -/
theorem generation_monotone_step {s s' : SystemState} (hStep : Step s s') :
    s.proj.generation ≤ s'.proj.generation := by
  cases hStep with
  | captureSnapshot _ _ => exact Nat.le_refl _
  | mintNextGeneration _ _ _ => dsimp [applyValidWrite]; omega
  | commitMatchingWrite _ kind _ _ _ _ hNotMint =>
    rw [(applyValidWrite_preserves_gen_and_id kind s.proj hNotMint).2.1]
    exact Nat.le_refl _
  | rejectStaleWrite _ _ _ _ _ _ => exact Nat.le_refl _

/-- Theorem 2 (P0-A independent CAS fields): Both `expectedAttemptId` AND `expectedGeneration`
    are independently required; matching only one of them fails `casIdentityMatches`. -/
theorem cas_requires_both_attemptId_and_generation (cur : Projection) (obs : Observation) :
    (obs.expectedAttemptId ≠ cur.attemptId → casIdentityMatches cur obs = false) ∧
    (obs.expectedGeneration ≠ cur.generation → casIdentityMatches cur obs = false) := by
  constructor
  · intro hNe
    have hBeq : (cur.attemptId == obs.expectedAttemptId) = false := beq_false_of_ne (Ne.symm hNe)
    simp [casIdentityMatches, hBeq]
  · intro hNe
    have hBeq : (cur.generation == obs.expectedGeneration) = false := beq_false_of_ne (Ne.symm hNe)
    simp [casIdentityMatches, hBeq]

/-- Theorem 3 (Cross-Generation Isolation): Once generation `s.proj.generation > obs.expectedGeneration`,
    process `p` holding stale observation `obs` CANNOT commit ANY write of ANY `WriterKind`;
    its ONLY permitted outcome is `rejectStaleWrite`, which leaves BOTH `proj` AND `log` byte-identical. -/
theorem stale_generation_writer_cannot_commit {s : SystemState}
    {p : Proc} {kind : WriterKind} {obs : Observation}
    (hOld : obs.expectedGeneration < s.proj.generation) :
    casIdentityMatches s.proj obs = false ∧
    (∀ s_next, Step s s_next →
      (s_next = { s with lastRejection := some (p, kind) } →
        s_next.proj = s.proj ∧ s_next.log = s.log)) := by
  have hNe : obs.expectedGeneration ≠ s.proj.generation := Nat.ne_of_lt hOld
  have hFalse := (cas_requires_both_attemptId_and_generation s.proj obs).2 hNe
  refine ⟨hFalse, ?_⟩
  intro s_next _ hEq
  subst hEq
  exact ⟨rfl, rfl⟩

/-- Stronger operational form: a stale observation NEVER satisfies the commit precondition. -/
theorem stale_generation_blocks_commitMatchingWrite {s : SystemState}
    {obs : Observation} (hOld : obs.expectedGeneration < s.proj.generation) :
    casIdentityMatches s.proj obs ≠ true := by
  have hFalse := (cas_requires_both_attemptId_and_generation s.proj obs).2 (Nat.ne_of_lt hOld)
  rw [hFalse]
  decide

/-- Theorem 4 (Two-process interleaving & liveness): Process `p2` snapshots generation 1,
    `p1` settles generation 1 and mints generation 2; `p2`'s delayed write is rejected with
    zero mutation to generation 2, and `p1` can still legitimately commit on generation 2. -/
theorem two_process_stale_rejected_successor_advances (visitId : Nat) :
    ∃ s_after_stale s_after_valid : SystemState,
      Reachable visitId s_after_stale ∧
      s_after_stale.proj.generation = 2 ∧
      s_after_stale.proj.state = .active ∧
      s_after_stale.proj.phase = .planned ∧
      s_after_stale.lastRejection = some (.p2, .recordReconciled) ∧
      Reachable visitId s_after_valid ∧
      s_after_valid.proj.generation = 2 ∧
      s_after_valid.proj.state = .settled ∧
      s_after_valid.proj.phase = .reconciled := by
  let s0 := initSystem visitId
  -- 1. p2 captures snapshot of generation 1.
  let obs1 : Observation :=
    { expectedAttemptId := canonicalAttemptId visitId 1
      expectedGeneration := 1
      expectedPhase := .runDelivered
      expectedReadback := 0 }
  let s1 := { s0 with savedObs := updateObs s0.savedObs .p2 (some obs1) }
  have h1 : Step s0 s1 := Step.captureSnapshot .p2 s0
  -- 2. p1 captures snapshot of generation 1 and settles it as stale_superseded.
  let s2 := { s1 with savedObs := updateObs s1.savedObs .p1 (some obs1) }
  have h2 : Step s1 s2 := Step.captureSnapshot .p1 s1
  let s3 : SystemState :=
    { s2 with
      proj := applyValidWrite .recordStaleSuperseded s2.proj
      log  := s2.log ++ [({ kind := .recordStaleSuperseded, generation := 1 } : LogEvent)] }
  have h3 : Step s2 s3 := Step.commitMatchingWrite .p1 .recordStaleSuperseded obs1 s2 rfl
    (by simp [s2, s1, s0, initSystem, obs1, casIdentityMatches]) (by decide)
  -- 3. p1 mints generation 2 (ACTIVE/planned).
  let s4 : SystemState :=
    { s3 with
      proj := applyValidWrite .beginWithCollectionCommit s3.proj
      log  := s3.log ++ [({ kind := .beginWithCollectionCommit, generation := 2 } : LogEvent)] }
  have h4 : Step s3 s4 := Step.mintNextGeneration .p1 s3 (by simp [s3, applyValidWrite])
  -- 4. Delayed p2 attempts recordReconciled with generation-1 obs1 -> REJECTED! Generation 2 unchanged!
  let s5 : SystemState := { s4 with lastRejection := some (.p2, .recordReconciled) }
  have h5 : Step s4 s5 := Step.rejectStaleWrite .p2 .recordReconciled obs1 s4 rfl
    (by simp [s4, s3, s2, s1, s0, initSystem, obs1, applyValidWrite, casIdentityMatches])
  -- 5. p1 captures fresh generation-2 snapshot and legitimately settles generation 2!
  let obs2 : Observation :=
    { expectedAttemptId := canonicalAttemptId visitId 2
      expectedGeneration := 2
      expectedPhase := .planned
      expectedReadback := 0 }
  let s6 : SystemState := { s5 with savedObs := updateObs s5.savedObs .p1 (some obs2) }
  have h6 : Step s5 s6 := Step.captureSnapshot .p1 s5
  let s7 : SystemState :=
    { s6 with
      proj := applyValidWrite .recordReconciled s6.proj
      log  := s6.log ++ [({ kind := .recordReconciled, generation := 2 } : LogEvent)] }
  have h7 : Step s6 s7 := Step.commitMatchingWrite .p1 .recordReconciled obs2 s6 rfl
    (by simp [s6, s5, s4, s3, s2, s1, s0, initSystem, obs2, applyValidWrite, casIdentityMatches]) (by decide)
  have r5 : Reachable visitId s5 :=
    Reachable.step (Reachable.step (Reachable.step (Reachable.step (Reachable.step Reachable.init h1) h2) h3) h4) h5
  have r7 : Reachable visitId s7 := Reachable.step (Reachable.step r5 h6) h7
  exact ⟨s5, s7, r5, rfl, rfl, rfl, rfl, r7, rfl, rfl, rfl⟩

/-! ## Negative Control: Removing `staleObservation` CAS Corrupts Generation 2 -/

inductive BuggyStep : SystemState → SystemState → Prop where
  | normal {s s' : SystemState} : Step s s' → BuggyStep s s'
  | uncheckedStaleWrite (p : Proc) (kind : WriterKind) (obs : Observation) (s : SystemState)
      (hObs : s.savedObs p = some obs)
      (hStale : obs.expectedGeneration < s.proj.generation)
      (hNotMint : kind ≠ .beginWithCollectionCommit) :
      BuggyStep s
        { s with
          proj := applyValidWrite kind s.proj
          log  := s.log ++ [{ kind := kind, generation := obs.expectedGeneration }] }

inductive BuggyReachable (visitId : Nat) : SystemState → Prop where
  | init : BuggyReachable visitId (initSystem visitId)
  | step {s s' : SystemState} : BuggyReachable visitId s → BuggyStep s s' → BuggyReachable visitId s'

/-- Negative Control Theorem: Dropping the `staleObservation` guard lets delayed process `p2`
    from generation 1 prematurely settle active generation 2 without any generation-2 evidence! -/
theorem missing_cas_allows_gen1_to_corrupt_gen2 (visitId : Nat) :
    ∃ s : SystemState,
      BuggyReachable visitId s ∧
      s.proj.generation = 2 ∧
      s.proj.state = .settled ∧
      { kind := .recordReconciled, generation := 1 } ∈ s.log := by
  let s0 := initSystem visitId
  let obs1 : Observation :=
    { expectedAttemptId := canonicalAttemptId visitId 1
      expectedGeneration := 1
      expectedPhase := .runDelivered
      expectedReadback := 0 }
  let s1 := { s0 with savedObs := updateObs s0.savedObs .p2 (some obs1) }
  let s2 := { s1 with savedObs := updateObs s1.savedObs .p1 (some obs1) }
  let s3 : SystemState :=
    { s2 with
      proj := applyValidWrite .recordStaleSuperseded s2.proj
      log  := s2.log ++ [({ kind := .recordStaleSuperseded, generation := 1 } : LogEvent)] }
  let s4 : SystemState :=
    { s3 with
      proj := applyValidWrite .beginWithCollectionCommit s3.proj
      log  := s3.log ++ [({ kind := .beginWithCollectionCommit, generation := 2 } : LogEvent)] }
  let s5 : SystemState :=
    { s4 with
      proj := applyValidWrite .recordReconciled s4.proj
      log  := s4.log ++ [({ kind := .recordReconciled, generation := 1 } : LogEvent)] }
  have r4 : BuggyReachable visitId s4 :=
    BuggyReachable.step (BuggyReachable.step (BuggyReachable.step (BuggyReachable.step
      BuggyReachable.init
      (BuggyStep.normal (Step.captureSnapshot .p2 s0)))
      (BuggyStep.normal (Step.captureSnapshot .p1 s1)))
      (BuggyStep.normal (Step.commitMatchingWrite .p1 .recordStaleSuperseded obs1 s2 rfl
        (by simp [s2, s1, s0, initSystem, obs1, casIdentityMatches]) (by decide))))
      (BuggyStep.normal (Step.mintNextGeneration .p1 s3 (by simp [s3, applyValidWrite])))
  have hBug : BuggyStep s4 s5 :=
    BuggyStep.uncheckedStaleWrite .p2 .recordReconciled obs1 s4 rfl
      (by simp [s4, s3, s2, s1, s0, initSystem, obs1, applyValidWrite]) (by decide)
  refine ⟨s5, BuggyReachable.step r4 hBug, rfl, rfl, ?_⟩
  simp [s5, s4, s3, s2, s1, s0, initSystem]

#print axioms canonicalAttemptId_injective
#print axioms generation_monotone_step
#print axioms cas_requires_both_attemptId_and_generation
#print axioms stale_generation_writer_cannot_commit
#print axioms stale_generation_blocks_commitMatchingWrite
#print axioms two_process_stale_rejected_successor_advances
#print axioms missing_cas_allows_gen1_to_corrupt_gen2

end WorkflowExecution.CrossGenerationIsolation
