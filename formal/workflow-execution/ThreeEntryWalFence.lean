/-
  ThreeEntryWalFence.lean — Formal verification of the write-ahead delivery fence
  across all three send entry points in @agent-core/workflow-execution:
    1. Entry.normalAdmit     (packages/workflow-execution/src/engine.js:admitDueIntent)
    2. Entry.ownerResume     (packages/workflow-execution/src/owner-assistance-resume-engine.js:continuePlannedOwnerResume)
    3. Entry.blockedRecovery (packages/workflow-execution/src/recovery/operation.js:recoverAttempt)

  Governing accepted contracts (unmodified):
    - AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2 (carries CTR-WAE-012 / CTR-WAE-013)
    - AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5 (carries CTR-WEC1-008 owner-resume crash fence)
    - WPBC-L3A T1 bounded pre-execution rewind (closed 3-code allowlist, MAX_DELIVERY_REWINDS = 2)

  Proved properties (zero sorry, standard axioms only):
    1. `fence_at_most_once`: at most one durable `delivery_started` fence per attempt.
    2. `wal_precedes_every_router_call`: every Router invocation requires a prior, unique,
       same-key durable `delivery_started` fence.
    3. `append_failure_zero_router_calls`: a failed durable fence append yields zero Router calls.
    4. `no_second_entry_after_fence`: once `delivery_started` is durable, no entry (normal,
       owner-resume, or blocked-recovery) may start a fresh fence or second delivery.
    5. `bounded_rewind_preserves_single_execution`: WPBC-L3A T1 bounded pre-exec rewind
       (normalAdmit only, closed allowlist, <= 2 rewinds) preserves same key, single fence,
       bounded RPC count <= 3, and effectiveExecutions <= 1.
    6. `post_cutover_failure_never_rewinds`: any post-cutover failure or crash/lost ACK
       terminates further dispatch (zero blind retries).
    7. `missing_fence_breaks_wal_invariant`: negative control showing that omitting the fence
       in ANY of the 3 entries makes an unsafe state (`routerCalls = 1 ∧ ¬fenceDurable`) reachable.
-/

namespace WorkflowExecution.ThreeEntryWalFence

/-- The three production send entry points in `packages/workflow-execution/src/`. -/
inductive Entry where
  | normalAdmit     -- engine.js: admitDueIntent
  | ownerResume     -- owner-assistance-resume-engine.js: continuePlannedOwnerResume
  | blockedRecovery -- recovery/operation.js: recoverAttempt / reconcileBlocked
  deriving DecidableEq, Repr

/-- Rejection codes returned synchronously by `deliverRun` (or exception/crash). -/
inductive RejectionCode where
  | turnFenced               -- AGENT_PROCESS_TURN_FENCED
  | recoveryStartupBlocked   -- AGENT_PROCESS_RECOVERY_STARTUP_BLOCKED
  | credentialUnavailable    -- credential_unavailable
  | http5xx                  -- post-cutover / unknown
  | timeout                  -- post-cutover / unknown
  | transportFailure         -- post-cutover / unknown
  | agentDisabled            -- non-allowlisted rejection
  | engineError              -- thrown exception / lost ACK
  deriving DecidableEq, Repr

/-- Evidence class matching `classifyDeliveryFailure` in `src/delivery-reentry.js`. -/
inductive FailureEvidence where
  | trustedNotExecuted
  | effectUnknown
  deriving DecidableEq, Repr

/-- Pure mirror of `classifyDeliveryFailure` (`delivery-reentry.js:51-66`). -/
def classifyRejection : RejectionCode → FailureEvidence
  | .turnFenced             => .trustedNotExecuted
  | .recoveryStartupBlocked => .trustedNotExecuted
  | .credentialUnavailable  => .trustedNotExecuted
  | .http5xx                => .effectUnknown
  | .timeout                => .effectUnknown
  | .transportFailure       => .effectUnknown
  | .agentDisabled          => .effectUnknown
  | .engineError            => .effectUnknown

/-- Maximum bounded pre-execution rewinds (`engine.js:133`). -/
def maxDeliveryRewinds : Nat := 2

/-- Attempt phase in `ExecutionLedger` (`ledger-events.js`). -/
inductive Phase where
  | planned
  | resolutionBlocked
  | deliveryStarted
  | runDelivered
  | deliveryFailed
  | reconciled
  deriving DecidableEq, Repr

/-- Attempt top-level state (`ledger.js:54`). -/
inductive AttemptState where
  | active
  | settled
  | needsReview
  deriving DecidableEq, Repr

/-- Single-attempt execution model parameterized by deterministic `attemptKey`.
    `lockHeldBy` models the FIFO + cross-process `OwnerLock` serialization:
    only the entry currently holding the lock may mutate the ledger and invoke Router. -/
structure State where
  attemptKey          : Nat
  isOwnerResumePlan   : Bool
  state               : AttemptState
  phase               : Phase
  recoveryAuthorized  : Bool
  fenceDurable        : Bool
  fenceCount          : Nat
  fenceKey            : Option Nat
  lockHeldBy          : Option Entry
  awaitingRouter      : Bool
  canRewind           : Bool
  rewindCount         : Nat
  routerCalls         : Nat
  lastCallKey         : Option Nat
  effectiveExecutions : Nat
  deriving DecidableEq, Repr

/-- Initial state right after `attempt_planned` is durably appended for an attempt. -/
def initPlanned (key : Nat) (ownerResumePlan : Bool) : State :=
  { attemptKey          := key
    isOwnerResumePlan   := ownerResumePlan
    state               := .active
    phase               := .planned
    recoveryAuthorized  := false
    fenceDurable        := false
    fenceCount          := 0
    fenceKey            := none
    lockHeldBy          := none
    awaitingRouter      := false
    canRewind           := false
    rewindCount         := 0
    routerCalls         := 0
    lastCallKey         := none
    effectiveExecutions := 0 }

/-- Concrete actions across all three entry points and ledger/Router seams. -/
inductive Action where
  | acquireEntry        (e : Entry)
  | recordResBlocked    -- resolution fails before fence (normalAdmit or blockedRecovery)
  | authorizeRecovery   -- E6: record.recoveryAuthorized before fresh re-resolution
  | appendFenceFail     -- EIO / sync failure during recordDeliveryStarted
  | appendFenceCommit   -- durable append + fsync of delivery_started
  | invokeRouterInitial -- first deliverRun(requestId = attemptKey) after fence
  | routerDelivered     -- deliverRun returns { ok: true } -> run_delivered
  | routerRejected      (code : RejectionCode) -- deliverRun returns { ok: false, code }
  | rewindPreExec       -- WPBC-L3A T1 bounded rewind on trusted_not_executed (normalAdmit only)
  | finalizeDeliveryFailed -- commit delivery_failed (NEEDS_REVIEW) after rejection/exhaustion
  | routerCrashOrThrow  -- deliverRun throws or process crashes (lost ACK; effect unknown!)
  | reconcileUnverified -- next reconcileOnce sees ACTIVE/delivery_started -> NEEDS_REVIEW/reconciled
  | releaseLockNoFence  -- pre-fence bailout (e.g., resume_proof_unavailable / E4-E5 refusal)
  deriving DecidableEq, Repr

/-- Entry precondition gate matching the exact guards in all three source modules. -/
def entryEligible (e : Entry) (s : State) : Prop :=
  s.lockHeldBy = none ∧
  s.state = .active ∧
  s.fenceDurable = false ∧
  match e with
  | .normalAdmit     => s.phase = .planned ∧ s.isOwnerResumePlan = false
  | .ownerResume     => s.phase = .planned ∧ s.isOwnerResumePlan = true
  | .blockedRecovery => s.phase = .resolutionBlocked

/-- Single-step transition relation faithfully modeling all 3 entry points. -/
inductive Step : State → Action → State → Prop where
  | acquireEntry (e : Entry) (s : State)
      (hElig : entryEligible e s) :
      Step s (.acquireEntry e) { s with lockHeldBy := some e }

  | recordResBlocked (e : Entry) (s : State)
      (hLock : s.lockHeldBy = some e)
      (hEntry : e = .normalAdmit ∨ e = .blockedRecovery)
      (hState : s.state = .active)
      (hNoFence : s.fenceDurable = false)
      (hPhase : s.phase = .planned ∨ s.phase = .resolutionBlocked) :
      Step s .recordResBlocked
        { s with
          phase := .resolutionBlocked
          lockHeldBy := none }

  | authorizeRecovery (s : State)
      (hLock : s.lockHeldBy = some .blockedRecovery)
      (hState : s.state = .active)
      (hPhase : s.phase = .resolutionBlocked)
      (hNoFence : s.fenceDurable = false) :
      Step s .authorizeRecovery { s with recoveryAuthorized := true }

  | releaseLockNoFence (e : Entry) (s : State)
      (hLock : s.lockHeldBy = some e)
      (hNoFence : s.fenceDurable = false) :
      Step s .releaseLockNoFence { s with lockHeldBy := none }

  | appendFenceFail (e : Entry) (s : State)
      (hLock : s.lockHeldBy = some e)
      (hState : s.state = .active)
      (hNoFence : s.fenceDurable = false)
      (hPhase : s.phase = .planned ∨ s.phase = .resolutionBlocked) :
      -- In normalAdmit, catch records delivery_failed (no delivery_started);
      -- in ownerResume / blockedRecovery, attempt remains ACTIVE pre-delivery.
      -- In ALL cases: fenceDurable stays false and routerCalls is untouched (0).
      Step s .appendFenceFail
        { s with
          state := if e = .normalAdmit then .needsReview else s.state
          phase := if e = .normalAdmit then .deliveryFailed else s.phase
          lockHeldBy := none }

  | appendFenceCommit (e : Entry) (s : State)
      (hLock : s.lockHeldBy = some e)
      (hState : s.state = .active)
      (hNoFence : s.fenceDurable = false)
      (hPhase : s.phase = .planned ∨ s.phase = .resolutionBlocked)
      (hAuth : e = .blockedRecovery → s.recoveryAuthorized = true) :
      Step s .appendFenceCommit
        { s with
          phase := .deliveryStarted
          fenceDurable := true
          fenceCount := s.fenceCount + 1
          fenceKey := some s.attemptKey
          awaitingRouter := true }

  | invokeRouterInitial (e : Entry) (s : State)
      (hLock : s.lockHeldBy = some e)
      (hState : s.state = .active)
      (hPhase : s.phase = .deliveryStarted)
      (hFence : s.fenceDurable = true)
      (hWait : s.awaitingRouter = true)
      (hZero : s.routerCalls = 0) :
      Step s .invokeRouterInitial
        { s with
          awaitingRouter := false
          routerCalls := s.routerCalls + 1
          lastCallKey := some s.attemptKey }

  | routerDelivered (e : Entry) (s : State)
      (hLock : s.lockHeldBy = some e)
      (hState : s.state = .active)
      (hPhase : s.phase = .deliveryStarted)
      (hFence : s.fenceDurable = true)
      (hCalled : s.routerCalls > 0)
      (hNoRewind : s.canRewind = false)
      (hExec0 : s.effectiveExecutions = 0) :
      Step s .routerDelivered
        { s with
          phase := .runDelivered
          effectiveExecutions := s.effectiveExecutions + 1
          lockHeldBy := none }

  | routerRejected (e : Entry) (code : RejectionCode) (s : State)
      (hLock : s.lockHeldBy = some e)
      (hState : s.state = .active)
      (hPhase : s.phase = .deliveryStarted)
      (hFence : s.fenceDurable = true)
      (hCalled : s.routerCalls > 0)
      (hNoRewind : s.canRewind = false)
      (hExec0 : s.effectiveExecutions = 0) :
      -- If trustedNotExecuted, Router proved zero execution before cutover.
      -- If effectUnknown, Router MAY have executed (conservatively count 1 execution).
      Step s (.routerRejected code)
        { s with
          canRewind :=
            (e == .normalAdmit) &&
            (classifyRejection code == .trustedNotExecuted) &&
            (s.rewindCount < maxDeliveryRewinds)
          effectiveExecutions :=
            if classifyRejection code = .trustedNotExecuted then 0 else 1 }

  | rewindPreExec (s : State)
      (hLock : s.lockHeldBy = some .normalAdmit)
      (hState : s.state = .active)
      (hPhase : s.phase = .deliveryStarted)
      (hFence : s.fenceDurable = true)
      (hCan : s.canRewind = true)
      (hBound : s.rewindCount < maxDeliveryRewinds)
      (hExec0 : s.effectiveExecutions = 0) :
      Step s .rewindPreExec
        { s with
          canRewind := false
          rewindCount := s.rewindCount + 1
          routerCalls := s.routerCalls + 1
          lastCallKey := some s.attemptKey }

  | finalizeDeliveryFailed (e : Entry) (s : State)
      (hLock : s.lockHeldBy = some e)
      (hState : s.state = .active)
      (hPhase : s.phase = .deliveryStarted)
      (hFence : s.fenceDurable = true)
      (hCalled : s.routerCalls > 0)
      (hNoRewind : s.canRewind = false) :
      Step s .finalizeDeliveryFailed
        { s with
          state := .needsReview
          phase := .deliveryFailed
          lockHeldBy := none }

  | routerCrashOrThrow (e : Entry) (s : State)
      (hLock : s.lockHeldBy = some e)
      (hState : s.state = .active)
      (hPhase : s.phase = .deliveryStarted)
      (hFence : s.fenceDurable = true)
      (hCalled : s.routerCalls > 0)
      (hExec0 : s.effectiveExecutions = 0) :
      -- Crash / thrown exception after fence & invocation:
      --   normalAdmit & ownerResume catch and append delivery_failed (NEEDS_REVIEW);
      --   blockedRecovery (or SIGKILL on any entry) leaves ACTIVE/delivery_started
      --   until reconcileOnce settles it as NEEDS_REVIEW/reconciled (delivery_unverified).
      -- Effect is conservatively unknown (at most 1 execution).
      Step s .routerCrashOrThrow
        { s with
          state := if e = .blockedRecovery then .active else .needsReview
          phase := if e = .blockedRecovery then .deliveryStarted else .deliveryFailed
          canRewind := false
          effectiveExecutions := 1
          lockHeldBy := none }

  | reconcileUnverified (s : State)
      (hLock : s.lockHeldBy = none)
      (hState : s.state = .active)
      (hPhase : s.phase = .deliveryStarted)
      (hFence : s.fenceDurable = true) :
      Step s .reconcileUnverified
        { s with
          state := .needsReview
          phase := .reconciled }

/-- Reachability from a freshly planned attempt. -/
inductive Reachable (key : Nat) (ownerResumePlan : Bool) : State → Prop where
  | init : Reachable key ownerResumePlan (initPlanned key ownerResumePlan)
  | step {s s' : State} {a : Action} :
      Reachable key ownerResumePlan s → Step s a s' → Reachable key ownerResumePlan s'

/-- Inductive invariant binding all WAL fence and single-execution obligations together. -/
structure SafeInv (key : Nat) (s : State) : Prop where
  keyFixed          : s.attemptKey = key
  fenceCountMatch   : s.fenceCount = if s.fenceDurable then 1 else 0
  fenceKeyMatch     : s.fenceDurable = true → s.fenceKey = some key
  noFenceNoCalls    : s.fenceDurable = false → s.routerCalls = 0
  noFenceNoRewind   : s.fenceDurable = false → s.rewindCount = 0 ∧ s.canRewind = false
  noFenceNoExec     : s.fenceDurable = false → s.effectiveExecutions = 0
  noFenceNoAwait    : s.fenceDurable = false → s.awaitingRouter = false
  callsKeyMatch     : s.routerCalls > 0 → s.lastCallKey = some key
  rewindBound       : s.rewindCount ≤ maxDeliveryRewinds
  callsBound        : s.routerCalls ≤ 1 + s.rewindCount
  rewindRequiresCall : s.canRewind = true → s.routerCalls > 0 ∧ s.effectiveExecutions = 0 ∧ s.rewindCount < maxDeliveryRewinds
  rewindOnlyNormal  : s.canRewind = true → s.lockHeldBy = some .normalAdmit
  execBound         : s.effectiveExecutions ≤ 1
  execRequiresCall  : s.effectiveExecutions > 0 → s.routerCalls > 0
  awaitZeroCalls    : s.awaitingRouter = true → s.routerCalls = 0
  preFencePhase     : s.fenceDurable = false →
                      (s.phase = .planned ∨ s.phase = .resolutionBlocked ∨
                       (s.phase = .deliveryFailed ∧ s.state = .needsReview))
  postFencePhase    : s.fenceDurable = true →
                      (s.phase = .deliveryStarted ∨ s.phase = .runDelivered ∨
                       s.phase = .deliveryFailed ∨ s.phase = .reconciled)

theorem safeInv_init (key : Nat) (ownerResumePlan : Bool) :
    SafeInv key (initPlanned key ownerResumePlan) := by
  refine
    { keyFixed := rfl
      fenceCountMatch := rfl
      fenceKeyMatch := by intro h; cases h
      noFenceNoCalls := by intro _; rfl
      noFenceNoRewind := by intro _; exact ⟨rfl, rfl⟩
      noFenceNoExec := by intro _; rfl
      noFenceNoAwait := by intro _; rfl
      callsKeyMatch := by intro h; simp [initPlanned] at h
      rewindBound := by simp [initPlanned, maxDeliveryRewinds]
      callsBound := by simp [initPlanned]
      rewindRequiresCall := by intro h; cases h
      rewindOnlyNormal := by intro h; cases h
      execBound := by simp [initPlanned]
      execRequiresCall := by intro h; simp [initPlanned] at h
      awaitZeroCalls := by intro h; cases h
      preFencePhase := by intro _; left; rfl
      postFencePhase := by intro h; cases h }

theorem safeInv_step {key : Nat} {s s' : State} {a : Action}
    (hInv : SafeInv key s) (hStep : Step s a s') : SafeInv key s' := by
  cases hStep with
  | acquireEntry e s hElig =>
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := hInv.noFenceNoCalls
        noFenceNoRewind := hInv.noFenceNoRewind
        noFenceNoExec := hInv.noFenceNoExec
        noFenceNoAwait := hInv.noFenceNoAwait
        callsKeyMatch := hInv.callsKeyMatch
        rewindBound := hInv.rewindBound
        callsBound := hInv.callsBound
        rewindRequiresCall := hInv.rewindRequiresCall
        rewindOnlyNormal := by
          intro hCan
          have hFalse := (hInv.noFenceNoRewind hElig.2.2.1).2
          rw [hFalse] at hCan; cases hCan
        execBound := hInv.execBound
        execRequiresCall := hInv.execRequiresCall
        awaitZeroCalls := hInv.awaitZeroCalls
        preFencePhase := hInv.preFencePhase
        postFencePhase := hInv.postFencePhase }
  | recordResBlocked e s hLock hEntry hState hNoFence hPhase =>
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := hInv.noFenceNoCalls
        noFenceNoRewind := hInv.noFenceNoRewind
        noFenceNoExec := hInv.noFenceNoExec
        noFenceNoAwait := hInv.noFenceNoAwait
        callsKeyMatch := hInv.callsKeyMatch
        rewindBound := hInv.rewindBound
        callsBound := hInv.callsBound
        rewindRequiresCall := hInv.rewindRequiresCall
        rewindOnlyNormal := by
          intro hCan
          have hFalse := (hInv.noFenceNoRewind hNoFence).2
          rw [hFalse] at hCan; cases hCan
        execBound := hInv.execBound
        execRequiresCall := hInv.execRequiresCall
        awaitZeroCalls := hInv.awaitZeroCalls
        preFencePhase := by intro _; right; left; rfl
        postFencePhase := by intro h; rw [hNoFence] at h; cases h }
  | authorizeRecovery s hLock hState hPhase hNoFence =>
    exact
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := hInv.noFenceNoCalls
        noFenceNoRewind := hInv.noFenceNoRewind
        noFenceNoExec := hInv.noFenceNoExec
        noFenceNoAwait := hInv.noFenceNoAwait
        callsKeyMatch := hInv.callsKeyMatch
        rewindBound := hInv.rewindBound
        callsBound := hInv.callsBound
        rewindRequiresCall := hInv.rewindRequiresCall
        rewindOnlyNormal := hInv.rewindOnlyNormal
        execBound := hInv.execBound
        execRequiresCall := hInv.execRequiresCall
        awaitZeroCalls := hInv.awaitZeroCalls
        preFencePhase := hInv.preFencePhase
        postFencePhase := hInv.postFencePhase }
  | releaseLockNoFence e s hLock hNoFence =>
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := hInv.noFenceNoCalls
        noFenceNoRewind := hInv.noFenceNoRewind
        noFenceNoExec := hInv.noFenceNoExec
        noFenceNoAwait := hInv.noFenceNoAwait
        callsKeyMatch := hInv.callsKeyMatch
        rewindBound := hInv.rewindBound
        callsBound := hInv.callsBound
        rewindRequiresCall := hInv.rewindRequiresCall
        rewindOnlyNormal := by
          intro hCan
          have hFalse := (hInv.noFenceNoRewind hNoFence).2
          rw [hFalse] at hCan; cases hCan
        execBound := hInv.execBound
        execRequiresCall := hInv.execRequiresCall
        awaitZeroCalls := hInv.awaitZeroCalls
        preFencePhase := hInv.preFencePhase
        postFencePhase := hInv.postFencePhase }
  | appendFenceFail e s hLock hState hNoFence hPhase =>
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := hInv.noFenceNoCalls
        noFenceNoRewind := hInv.noFenceNoRewind
        noFenceNoExec := hInv.noFenceNoExec
        noFenceNoAwait := hInv.noFenceNoAwait
        callsKeyMatch := hInv.callsKeyMatch
        rewindBound := hInv.rewindBound
        callsBound := hInv.callsBound
        rewindRequiresCall := hInv.rewindRequiresCall
        rewindOnlyNormal := by
          intro hCan
          have hFalse := (hInv.noFenceNoRewind hNoFence).2
          rw [hFalse] at hCan; cases hCan
        execBound := hInv.execBound
        execRequiresCall := hInv.execRequiresCall
        awaitZeroCalls := hInv.awaitZeroCalls
        preFencePhase := by
          intro _
          by_cases he : e = .normalAdmit
          · simp [he]
          · simp [he]
            cases hPhase with
            | inl hp => left; exact hp
            | inr hp => right; left; exact hp
        postFencePhase := by intro h; rw [hNoFence] at h; cases h }
  | appendFenceCommit e s hLock hState hNoFence hPhase hAuth =>
    have hFc0 : s.fenceCount = 0 := by
      have := hInv.fenceCountMatch; rw [hNoFence] at this; exact this
    have hCalls0 := hInv.noFenceNoCalls hNoFence
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := by simp [hFc0]
        fenceKeyMatch := by intro _; simp [hInv.keyFixed]
        noFenceNoCalls := by intro h; cases h
        noFenceNoRewind := by intro h; cases h
        noFenceNoExec := by intro h; cases h
        noFenceNoAwait := by intro h; cases h
        callsKeyMatch := hInv.callsKeyMatch
        rewindBound := hInv.rewindBound
        callsBound := hInv.callsBound
        rewindRequiresCall := hInv.rewindRequiresCall
        rewindOnlyNormal := hInv.rewindOnlyNormal
        execBound := hInv.execBound
        execRequiresCall := hInv.execRequiresCall
        awaitZeroCalls := by intro _; exact hCalls0
        preFencePhase := by intro h; cases h
        postFencePhase := by intro _; left; rfl }
  | invokeRouterInitial e s hLock hState hPhase hFence hWait hZero =>
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := by intro h; rw [hFence] at h; cases h
        noFenceNoRewind := by intro h; rw [hFence] at h; cases h
        noFenceNoExec := by intro h; rw [hFence] at h; cases h
        noFenceNoAwait := by intro _; rfl
        callsKeyMatch := by intro _; simp [hInv.keyFixed]
        rewindBound := hInv.rewindBound
        callsBound := by simp [hZero]
        rewindRequiresCall := by
          intro hCan
          have := (hInv.rewindRequiresCall hCan).1
          omega
        rewindOnlyNormal := hInv.rewindOnlyNormal
        execBound := hInv.execBound
        execRequiresCall := by intro _; dsimp; omega
        awaitZeroCalls := by intro h; cases h
        preFencePhase := by intro h; rw [hFence] at h; cases h
        postFencePhase := hInv.postFencePhase }
  | routerDelivered e s hLock hState hPhase hFence hCalled hNoRewind hExec0 =>
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := by intro h; rw [hFence] at h; cases h
        noFenceNoRewind := by intro h; rw [hFence] at h; cases h
        noFenceNoExec := by intro h; rw [hFence] at h; cases h
        noFenceNoAwait := by intro h; rw [hFence] at h; cases h
        callsKeyMatch := hInv.callsKeyMatch
        rewindBound := hInv.rewindBound
        callsBound := hInv.callsBound
        rewindRequiresCall := by intro hCan; rw [hNoRewind] at hCan; cases hCan
        rewindOnlyNormal := by intro hCan; rw [hNoRewind] at hCan; cases hCan
        execBound := by dsimp; omega
        execRequiresCall := by intro _; exact hCalled
        awaitZeroCalls := hInv.awaitZeroCalls
        preFencePhase := by intro h; rw [hFence] at h; cases h
        postFencePhase := by intro _; right; left; rfl }
  | routerRejected e code s hLock hState hPhase hFence hCalled hNoRewind hExec0 =>
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := by intro h; rw [hFence] at h; cases h
        noFenceNoRewind := by intro h; rw [hFence] at h; cases h
        noFenceNoExec := by intro h; rw [hFence] at h; cases h
        noFenceNoAwait := by intro h; rw [hFence] at h; cases h
        callsKeyMatch := hInv.callsKeyMatch
        rewindBound := hInv.rewindBound
        callsBound := hInv.callsBound
        rewindRequiresCall := by
          intro hCan
          simp only [Bool.and_eq_true, beq_iff_eq, decide_eq_true_eq] at hCan
          rcases hCan with ⟨⟨_, hTrusted⟩, hLt⟩
          refine ⟨hCalled, ?_, hLt⟩
          simp [hTrusted]
        rewindOnlyNormal := by
          intro hCan
          simp only [Bool.and_eq_true, beq_iff_eq, decide_eq_true_eq] at hCan
          rcases hCan with ⟨⟨hNorm, _⟩, _⟩
          subst hNorm
          exact hLock
        execBound := by
          dsimp; split <;> omega
        execRequiresCall := by
          intro _
          exact hCalled
        awaitZeroCalls := hInv.awaitZeroCalls
        preFencePhase := by intro h; rw [hFence] at h; cases h
        postFencePhase := hInv.postFencePhase }
  | rewindPreExec s hLock hState hPhase hFence hCan hBound hExec0 =>
    have hCalls := hInv.callsBound
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := by intro h; rw [hFence] at h; cases h
        noFenceNoRewind := by intro h; rw [hFence] at h; cases h
        noFenceNoExec := by intro h; rw [hFence] at h; cases h
        noFenceNoAwait := by intro h; rw [hFence] at h; cases h
        callsKeyMatch := by intro _; simp [hInv.keyFixed]
        rewindBound := by dsimp; omega
        callsBound := by dsimp; omega
        rewindRequiresCall := by intro h; cases h
        rewindOnlyNormal := by intro h; cases h
        execBound := hInv.execBound
        execRequiresCall := by intro _; dsimp; omega
        awaitZeroCalls := by
          intro hAwait
          have hCallGt := (hInv.rewindRequiresCall hCan).1
          have hCall0 := hInv.awaitZeroCalls hAwait
          omega
        preFencePhase := by intro h; rw [hFence] at h; cases h
        postFencePhase := hInv.postFencePhase }
  | finalizeDeliveryFailed e s hLock hState hPhase hFence hCalled hNoRewind =>
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := by intro h; rw [hFence] at h; cases h
        noFenceNoRewind := by intro h; rw [hFence] at h; cases h
        noFenceNoExec := by intro h; rw [hFence] at h; cases h
        noFenceNoAwait := by intro h; rw [hFence] at h; cases h
        callsKeyMatch := hInv.callsKeyMatch
        rewindBound := hInv.rewindBound
        callsBound := hInv.callsBound
        rewindRequiresCall := hInv.rewindRequiresCall
        rewindOnlyNormal := by intro hCan; rw [hNoRewind] at hCan; cases hCan
        execBound := hInv.execBound
        execRequiresCall := hInv.execRequiresCall
        awaitZeroCalls := hInv.awaitZeroCalls
        preFencePhase := by intro h; rw [hFence] at h; cases h
        postFencePhase := by intro _; right; right; left; rfl }
  | routerCrashOrThrow e s hLock hState hPhase hFence hCalled hExec0 =>
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := by intro h; rw [hFence] at h; cases h
        noFenceNoRewind := by intro h; rw [hFence] at h; cases h
        noFenceNoExec := by intro h; rw [hFence] at h; cases h
        noFenceNoAwait := by intro h; rw [hFence] at h; cases h
        callsKeyMatch := hInv.callsKeyMatch
        rewindBound := hInv.rewindBound
        callsBound := hInv.callsBound
        rewindRequiresCall := by intro h; cases h
        rewindOnlyNormal := by intro h; cases h
        execBound := by dsimp; omega
        execRequiresCall := by intro _; exact hCalled
        awaitZeroCalls := hInv.awaitZeroCalls
        preFencePhase := by intro h; rw [hFence] at h; cases h
        postFencePhase := by
          intro _
          by_cases he : e = .blockedRecovery
          · simp [he]
          · simp [he] }
  | reconcileUnverified s hLock hState hPhase hFence =>
    refine
      { keyFixed := hInv.keyFixed
        fenceCountMatch := hInv.fenceCountMatch
        fenceKeyMatch := hInv.fenceKeyMatch
        noFenceNoCalls := by intro h; rw [hFence] at h; cases h
        noFenceNoRewind := by intro h; rw [hFence] at h; cases h
        noFenceNoExec := by intro h; rw [hFence] at h; cases h
        noFenceNoAwait := by intro h; rw [hFence] at h; cases h
        callsKeyMatch := hInv.callsKeyMatch
        rewindBound := hInv.rewindBound
        callsBound := hInv.callsBound
        rewindRequiresCall := hInv.rewindRequiresCall
        rewindOnlyNormal := hInv.rewindOnlyNormal
        execBound := hInv.execBound
        execRequiresCall := hInv.execRequiresCall
        awaitZeroCalls := hInv.awaitZeroCalls
        preFencePhase := by intro h; rw [hFence] at h; cases h
        postFencePhase := by intro _; right; right; right; rfl }

/-- Master reachability theorem: `SafeInv` holds for every reachable state. -/
theorem safeInv_reachable {key : Nat} {ownerResumePlan : Bool} {s : State}
    (h : Reachable key ownerResumePlan s) : SafeInv key s := by
  induction h with
  | init => exact safeInv_init key ownerResumePlan
  | step _ hStep ih => exact safeInv_step ih hStep

/-! ## Primary Contract Theorems -/

/-- Theorem 1 (CTR-WAE-012): At most ONE durable `delivery_started` fence per attempt. -/
theorem fence_at_most_once {key : Nat} {ownerResumePlan : Bool} {s : State}
    (h : Reachable key ownerResumePlan s) : s.fenceCount ≤ 1 := by
  have hInv := safeInv_reachable h
  have := hInv.fenceCountMatch
  cases hF : s.fenceDurable <;> simp [hF] at this <;> omega

/-- Theorem 2 (CTR-WAE-012/013 + CTR-WEC1-008): Every Router invocation across ALL THREE
    entry points is preceded by a unique, same-key durable `delivery_started` fence. -/
theorem wal_precedes_every_router_call {key : Nat} {ownerResumePlan : Bool} {s : State}
    (h : Reachable key ownerResumePlan s) (hCall : s.routerCalls > 0) :
    s.fenceDurable = true ∧
    s.fenceCount = 1 ∧
    s.fenceKey = some key ∧
    s.lastCallKey = some key := by
  have hInv := safeInv_reachable h
  have hFence : s.fenceDurable = true := by
    cases hF : s.fenceDurable
    · have h0 := hInv.noFenceNoCalls hF; omega
    · rfl
  refine ⟨hFence, ?_, hInv.fenceKeyMatch hFence, hInv.callsKeyMatch hCall⟩
  have := hInv.fenceCountMatch
  rw [hFence] at this
  exact this

/-- Theorem 3: A failed fence append before commit yields zero Router calls and no fence. -/
theorem append_failure_zero_router_calls {key : Nat} {ownerResumePlan : Bool}
    {s s' : State} (h : Reachable key ownerResumePlan s)
    (hFail : Step s .appendFenceFail s') :
    s'.fenceDurable = false ∧ s'.routerCalls = 0 ∧ s'.effectiveExecutions = 0 := by
  have hInv := safeInv_reachable (Reachable.step h hFail)
  cases hFail with
  | appendFenceFail e s hLock hState hNoFence hPhase =>
    exact ⟨hNoFence, hInv.noFenceNoCalls hNoFence, hInv.noFenceNoExec hNoFence⟩

/-- Theorem 4: Once `delivery_started` is durable, NO entry point (`normalAdmit`,
    `ownerResume`, or `blockedRecovery`) can ever acquire a fresh delivery gate or
    write a second `delivery_started` fence — even after a crash or lost ACK. -/
theorem no_second_entry_after_fence {s s' : State} (hFence : s.fenceDurable = true) :
    (∀ e, ¬ Step s (.acquireEntry e) s') ∧ (¬ Step s .appendFenceCommit s') := by
  constructor
  · intro e hStep
    cases hStep with
    | acquireEntry _ _ hElig =>
      have := hElig.2.2.1
      rw [hFence] at this
      cases this
  · intro hStep
    cases hStep with
    | appendFenceCommit _ _ _ _ hNoFence _ _ =>
      rw [hFence] at hNoFence
      cases hNoFence

/-- Theorem 5 (WPBC-L3A T1): Bounded pre-exec rewind preserves single execution (`<= 1`),
    bounded RPC count (`<= 3`), same attempt key, and single `delivery_started` fence. -/
theorem bounded_rewind_preserves_single_execution {key : Nat} {ownerResumePlan : Bool} {s : State}
    (h : Reachable key ownerResumePlan s) :
    s.effectiveExecutions ≤ 1 ∧
    s.rewindCount ≤ maxDeliveryRewinds ∧
    s.routerCalls ≤ 1 + maxDeliveryRewinds := by
  have hInv := safeInv_reachable h
  have h1 := hInv.execBound
  have h2 := hInv.rewindBound
  have h3 := hInv.callsBound
  exact ⟨h1, h2, by omega⟩

/-- Theorem 6: Any post-cutover failure (`effectUnknown`) or crash/lost ACK prohibits
    any subsequent pre-execution rewind (`canRewind = false`, no `rewindPreExec` step). -/
theorem post_cutover_failure_never_rewinds {s s' s'' : State}
    (code : RejectionCode) (hUnknown : classifyRejection code = .effectUnknown)
    (hRej : Step s (.routerRejected code) s') :
    s'.canRewind = false ∧ ¬ Step s' .rewindPreExec s'' := by
  cases hRej with
  | routerRejected e _ _ hLock hState hPhase hFence hCalled hNoRewind hExec0 =>
    have hCanFalse : ((e == .normalAdmit) && (classifyRejection code == .trustedNotExecuted) &&
        (s.rewindCount < maxDeliveryRewinds)) = false := by
      simp [hUnknown]
    refine ⟨hCanFalse, ?_⟩
    intro hRew
    cases hRew with
    | rewindPreExec _ _ _ _ _ hCan _ _ =>
      rw [hCanFalse] at hCan
      cases hCan

theorem crash_after_fence_never_rewinds_or_reenters {s s' s'' : State}
    (hCrash : Step s .routerCrashOrThrow s') :
    s'.fenceDurable = true ∧
    (∀ e, ¬ Step s' (.acquireEntry e) s'') ∧
    ¬ Step s' .rewindPreExec s'' := by
  cases hCrash with
  | routerCrashOrThrow e _ hLock hState hPhase hFence hCalled hExec0 =>
    refine ⟨hFence, ?_, ?_⟩
    · intro e' hAcq
      cases hAcq with
      | acquireEntry _ _ hElig =>
        have := hElig.2.2.1
        rw [hFence] at this; cases this
    · intro hRew
      cases hRew with
      | rewindPreExec _ _ _ _ _ hCan _ _ => cases hCan

/-- Theorem 7 (Non-normal entries never rewind): `ownerResume` and `blockedRecovery`
    never enable `canRewind`, even on a pre-exec rejection code. -/
theorem non_normal_entry_never_rewinds {e : Entry} (hNotNorm : e ≠ .normalAdmit)
    {code : RejectionCode} {s s' : State}
    (hRej : Step s (.routerRejected code) s')
    (hLock : s.lockHeldBy = some e) :
    s'.canRewind = false := by
  cases hRej with
  | routerRejected e' _ _ hLock' _ _ _ _ _ _ =>
    rw [hLock] at hLock'
    injection hLock' with hEq
    subst hEq
    have hBeq : (e == .normalAdmit) = false := beq_false_of_ne hNotNorm
    simp [hBeq]

/-! ## Negative Control: Omitting the WAL Fence in ANY Entry Breaks Safety -/

/-- Buggy transition obtained by removing `recordDeliveryStarted()` from a single entry `buggyEntry`. -/
inductive BuggyStep (buggyEntry : Entry) : State → Action → State → Prop where
  | normal {s s' : State} {a : Action} : Step s a s' → BuggyStep buggyEntry s a s'
  | unguardedInvoke (s : State)
      (hLock : s.lockHeldBy = some buggyEntry)
      (hState : s.state = .active)
      (hNoFence : s.fenceDurable = false)
      (hPhase : s.phase = .planned ∨ s.phase = .resolutionBlocked) :
      BuggyStep buggyEntry s .invokeRouterInitial
        { s with
          routerCalls := s.routerCalls + 1
          lastCallKey := some s.attemptKey }

inductive BuggyReachable (buggyEntry : Entry) (key : Nat) (ownerResumePlan : Bool) : State → Prop where
  | init : BuggyReachable buggyEntry key ownerResumePlan (initPlanned key ownerResumePlan)
  | step {s s' : State} {a : Action} :
      BuggyReachable buggyEntry key ownerResumePlan s →
      BuggyStep buggyEntry s a s' →
      BuggyReachable buggyEntry key ownerResumePlan s'

/-- Negative control theorem: deleting the fence in ANY ONE of the three entries
    (`normalAdmit`, `ownerResume`, or `blockedRecovery`) makes an unsafe state
    (`routerCalls = 1 ∧ fenceDurable = false`) reachable. -/
theorem missing_fence_violates_wal_invariant (buggyEntry : Entry) (key : Nat) :
    ∃ (ownerResumePlan : Bool) (s : State),
      BuggyReachable buggyEntry key ownerResumePlan s ∧
      s.routerCalls = 1 ∧
      s.fenceDurable = false := by
  cases buggyEntry with
  | normalAdmit =>
    let s0 := initPlanned key false
    have h1 : BuggyStep .normalAdmit s0 (.acquireEntry .normalAdmit) { s0 with lockHeldBy := some .normalAdmit } :=
      BuggyStep.normal (Step.acquireEntry .normalAdmit s0 ⟨rfl, rfl, rfl, rfl, rfl⟩)
    let s1 := { s0 with lockHeldBy := some .normalAdmit }
    have h2 : BuggyStep .normalAdmit s1 .invokeRouterInitial
        { s1 with routerCalls := 1, lastCallKey := some key } :=
      BuggyStep.unguardedInvoke s1 rfl rfl rfl (Or.inl rfl)
    exact ⟨false, { s1 with routerCalls := 1, lastCallKey := some key },
      BuggyReachable.step (BuggyReachable.step BuggyReachable.init h1) h2, rfl, rfl⟩
  | ownerResume =>
    let s0 := initPlanned key true
    have h1 : BuggyStep .ownerResume s0 (.acquireEntry .ownerResume) { s0 with lockHeldBy := some .ownerResume } :=
      BuggyStep.normal (Step.acquireEntry .ownerResume s0 ⟨rfl, rfl, rfl, rfl, rfl⟩)
    let s1 := { s0 with lockHeldBy := some .ownerResume }
    have h2 : BuggyStep .ownerResume s1 .invokeRouterInitial
        { s1 with routerCalls := 1, lastCallKey := some key } :=
      BuggyStep.unguardedInvoke s1 rfl rfl rfl (Or.inl rfl)
    exact ⟨true, { s1 with routerCalls := 1, lastCallKey := some key },
      BuggyReachable.step (BuggyReachable.step BuggyReachable.init h1) h2, rfl, rfl⟩
  | blockedRecovery =>
    let s0 := initPlanned key false
    have h1 : BuggyStep .blockedRecovery s0 (.acquireEntry .normalAdmit) { s0 with lockHeldBy := some .normalAdmit } :=
      BuggyStep.normal (Step.acquireEntry .normalAdmit s0 ⟨rfl, rfl, rfl, rfl, rfl⟩)
    let s1 := { s0 with lockHeldBy := some .normalAdmit }
    have h2 : BuggyStep .blockedRecovery s1 .recordResBlocked
        { s1 with phase := .resolutionBlocked, lockHeldBy := none } :=
      BuggyStep.normal (Step.recordResBlocked .normalAdmit s1 rfl (Or.inl rfl) rfl rfl (Or.inl rfl))
    let s2 := { s1 with phase := .resolutionBlocked, lockHeldBy := none }
    have h3 : BuggyStep .blockedRecovery s2 (.acquireEntry .blockedRecovery)
        { s2 with lockHeldBy := some .blockedRecovery } :=
      BuggyStep.normal (Step.acquireEntry .blockedRecovery s2 ⟨rfl, rfl, rfl, rfl⟩)
    let s3 := { s2 with lockHeldBy := some .blockedRecovery }
    have h4 : BuggyStep .blockedRecovery s3 .invokeRouterInitial
        { s3 with routerCalls := 1, lastCallKey := some key } :=
      BuggyStep.unguardedInvoke s3 rfl rfl rfl (Or.inr rfl)
    exact ⟨false, { s3 with routerCalls := 1, lastCallKey := some key },
      BuggyReachable.step (BuggyReachable.step (BuggyReachable.step (BuggyReachable.step BuggyReachable.init h1) h2) h3) h4,
      rfl, rfl⟩

#print axioms fence_at_most_once
#print axioms wal_precedes_every_router_call
#print axioms append_failure_zero_router_calls
#print axioms no_second_entry_after_fence
#print axioms bounded_rewind_preserves_single_execution
#print axioms post_cutover_failure_never_rewinds
#print axioms crash_after_fence_never_rewinds_or_reenters
#print axioms non_normal_entry_never_rewinds
#print axioms missing_fence_violates_wal_invariant

end WorkflowExecution.ThreeEntryWalFence
