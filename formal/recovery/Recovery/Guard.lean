import Recovery.Model

namespace Recovery

@[simp] theorem clearFence_result (s : State) :
    (clearFence s).result = s.result := by
  unfold clearFence
  split <;> rfl

@[simp] theorem clearFence_wins (s : State) :
    (clearFence s).wins = s.wins := by
  unfold clearFence
  split <;> rfl

@[simp] theorem clearFence_matcher (s : State) :
    (clearFence s).matcher = s.matcher := by
  unfold clearFence
  split <;> rfl

@[simp] theorem clearFence_committed (s : State) :
    (clearFence s).committed = s.committed := by
  unfold clearFence
  split <;> rfl

@[simp] theorem clearFence_exit (s : State) :
    (clearFence s).exitObserved = s.exitObserved := by
  unfold clearFence
  split <;> rfl

@[simp] theorem releaseFence_result (s : State) :
    (releaseFence s).result = s.result := by
  dsimp only [releaseFence]
  split <;> simp

@[simp] theorem releaseFence_wins (s : State) :
    (releaseFence s).wins = s.wins := by
  dsimp only [releaseFence]
  split <;> simp

@[simp] theorem releaseFence_committed (s : State) :
    (releaseFence s).committed = s.committed := by
  dsimp only [releaseFence]
  split <;> simp

@[simp] theorem releaseFence_exit (s : State) :
    (releaseFence s).exitObserved = s.exitObserved := by
  dsimp only [releaseFence]
  split <;> simp

@[simp] theorem settleOnce_committed (s : State) (o : Outcome) (term : Termination) :
    (settleOnce s o term).committed = s.committed := by
  unfold settleOnce
  split <;> rfl

@[simp] theorem settleOnce_exit (s : State) (o : Outcome) (term : Termination) :
    (settleOnce s o term).exitObserved = s.exitObserved := by
  unfold settleOnce
  split <;> rfl

theorem no_proof_no_durable_cleanup (s : State)
    (h : hasTerminationProof s = false) : clearFence s = s := by
  simp [clearFence, canClear, h]

theorem active_clear_iff (s : State) (ha : s.fence = true) :
    (clearFence s).fence = false ↔ canClear s = true := by
  cases h : canClear s <;> simp [clearFence, ha, h]

theorem cleanup_requires_termination (s : State) (ha : s.fence = true)
    (hc : (clearFence s).fence = false) : hasTerminationProof s = true := by
  have h := (active_clear_iff s ha).mp hc
  simp only [canClear, Bool.and_eq_true] at h
  exact h.1

theorem reap_cleanup_requires_real_exit_and_registry (s : State)
    (ha : s.fence = true) (hr : requiresRealExit s = true)
    (hc : (clearFence s).fence = false) :
    s.exitObserved = true ∧ s.cleanup = .succeeded := by
  have h := (active_clear_iff s ha).mp hc
  simp [canClear, hasTerminationProof, hr] at h
  exact ⟨h.1.2, h.2⟩

theorem no_proof_keeps_local_fence (s : State)
    (hp : hasTerminationProof s = false) (ha : s.fence = true) :
    releaseFence s = s := by
  simp [releaseFence, no_proof_no_durable_cleanup s hp, ha]

theorem already_cleared_release_idempotent (s : State)
    (ha : s.fence = false) :
    releaseFence s = { s with localFence := false } := by
  simp [releaseFence, clearFence, ha]

theorem operator_without_proof_is_identity (s : State) (f : OperatorFacts)
    (h : hasTerminationProof s = false) : operatorRecover s f = s := by
  simp [operatorRecover, h]

theorem operator_wrong_snapshot_is_identity (s : State) (f : OperatorFacts)
    (h : f.exactSnapshot = false) : operatorRecover s f = s := by
  simp [operatorRecover, h]

theorem operator_live_owner_is_identity (s : State) (f : OperatorFacts)
    (h : f.liveOwnership = true) : operatorRecover s f = s := by
  simp [operatorRecover, h]

theorem operator_nonunique_is_identity (s : State) (f : OperatorFacts)
    (h : f.uniqueMatch = false) : operatorRecover s f = s := by
  simp [operatorRecover, h]

@[simp] theorem operator_result (s : State) (f : OperatorFacts) :
    (operatorRecover s f).result = s.result := by
  unfold operatorRecover
  split <;> simp

@[simp] theorem operator_wins (s : State) (f : OperatorFacts) :
    (operatorRecover s f).wins = s.wins := by
  unfold operatorRecover
  split <;> simp

/-- The generic guard deliberately accepts non-REAP trusted termination without
a real child exit; the Boolean fields denote already-validated stored evidence. -/
theorem non_reap_terminal_idle_can_clear (o : Outcome) (out : Nat) :
    let s : State := { result := some ⟨o, out⟩, termination := .terminalIdle }
    (clearFence s).fence = false ∧ s.exitObserved = false := by
  constructor <;> rfl

end Recovery
