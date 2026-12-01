import Recovery.Guard

namespace Recovery

def WinsValid (s : State) : Prop :=
  s.wins = if isSettled s then 1 else 0

/-- Scoped to a mounted committed handle. Runtime restart is a separate initial
state and is not a transition that silently preserves the private owner flag. -/
def PendingCommitted (s : State) : Prop :=
  s.committed = true → s.exitObserved = false →
    s.matcher = true ∧ isSettled s = false ∧ s.fence = true ∧ s.localFence = true

theorem settleOnce_preserves_winner (s : State) (r : Result)
    (h : s.result = some r) (o : Outcome) (term : Termination) :
    settleOnce s o term = s := by
  simp [settleOnce, isSettled, h]

theorem step_preserves_winner (s : State) (r : Result)
    (h : s.result = some r) (e : Event) :
    (step s e).result = some r ∧ (step s e).wins = s.wins := by
  cases e <;> simp [step, claim, commit, terminal, idle, realExit, isSettled, h]

theorem settleOnce_wins_valid (s : State) (o : Outcome) (term : Termination)
    (h : WinsValid s) : WinsValid (settleOnce s o term) := by
  unfold settleOnce
  split
  · exact h
  · rename_i hs
    simp [WinsValid, isSettled] at h ⊢
    simp [isSettled] at hs
    simp [hs] at h
    omega

theorem clear_wins_valid (s : State) (h : WinsValid s) :
    WinsValid (clearFence s) := by
  simpa [WinsValid, isSettled] using h

theorem release_wins_valid (s : State) (h : WinsValid s) :
    WinsValid (releaseFence s) := by
  simpa [WinsValid, isSettled] using h

theorem operator_wins_valid (s : State) (f : OperatorFacts) (h : WinsValid s) :
    WinsValid (operatorRecover s f) := by
  simpa [WinsValid, isSettled] using h

theorem step_wins_valid (s : State) (e : Event) (h : WinsValid s) :
    WinsValid (step s e) := by
  cases e with
  | claim =>
    simp only [step, claim]
    split <;> simpa [WinsValid, isSettled] using h
  | commit eligible =>
    simp only [step, commit]
    split <;> simpa [WinsValid, isSettled] using h
  | terminal trusted o output =>
    simp only [step, terminal]
    split <;> simpa [WinsValid, isSettled] using h
  | idle trusted =>
    simp only [step, idle]
    split
    · cases hp : s.parsed <;>
        apply release_wins_valid <;>
        simpa [hp, WinsValid, isSettled] using settleOnce_wins_valid s _ _ h
    · exact h
  | realExit trusted registry =>
    simp only [step, realExit]
    split
    · have ho : WinsValid { s with exitObserved := true, reap := if s.reap == .none then .none else .exitObserved } := by
        simpa [WinsValid, isSettled] using h
      have hw := settleOnce_wins_valid { s with exitObserved := true, reap := if s.reap == .none then .none else .exitObserved }
        (s.parsed.map terminalOutcome |>.getD .terminatedWithoutOutcome) .childExit ho
      split
      · apply release_wins_valid
        simpa [WinsValid, isSettled] using hw
      · simpa [WinsValid, isSettled] using hw
    · exact h
  | operator f => exact operator_wins_valid s f h
  | clear => exact clear_wins_valid s h
  | release => exact release_wins_valid s h

theorem reachable_wins_valid {s : State} (h : Reachable s) : WinsValid s := by
  induction h with
  | initial => rfl
  | restartLost => rfl
  | next _ e ih => exact step_wins_valid _ e ih

theorem reachable_settles_at_most_once {s : State} (h : Reachable s) : s.wins ≤ 1 := by
  have hw := reachable_wins_valid h
  unfold WinsValid at hw
  split at hw <;> omega

theorem terminal_retains_committed_matcher (s : State) (t : Bool) (o : Terminal) (out : Nat) :
    (terminal s t o out).matcher = s.matcher := by
  unfold terminal
  split <;> rfl

theorem committed_idle_is_identity (s : State) (trusted : Bool)
    (h : s.committed = true) : idle s trusted = s := by
  simp [idle, h]

theorem untrusted_exit_is_identity (s : State) (registry : Bool) :
    realExit s false registry = s := by
  simp [realExit]

theorem claim_pending (s : State) (h : PendingCommitted s) :
    PendingCommitted (claim s) := by
  unfold claim
  split <;> simpa [PendingCommitted, isSettled] using h

theorem commit_pending (s : State) (eligible : Bool) (h : PendingCommitted s) :
    PendingCommitted (commit s eligible) := by
  unfold commit
  split
  · rename_i hg
    simp_all [PendingCommitted, isSettled]
  · exact h

theorem terminal_pending (s : State) (trusted : Bool) (o : Terminal) (out : Nat)
    (h : PendingCommitted s) : PendingCommitted (terminal s trusted o out) := by
  unfold terminal
  split <;> simpa [PendingCommitted, isSettled] using h

theorem idle_pending (s : State) (trusted : Bool) (h : PendingCommitted s) :
    PendingCommitted (idle s trusted) := by
  dsimp only [idle]
  split
  · rename_i hg
    simp only [Bool.and_eq_true, Bool.not_eq_true] at hg
    have hn : s.committed = false := by
      cases hc : s.committed <;> simp_all
    cases hp : s.parsed <;> simp [hp, PendingCommitted, hn]
  · exact h

theorem real_exit_pending (s : State) (t r : Bool) (h : PendingCommitted s) :
    PendingCommitted (realExit s t r) := by
  dsimp only [realExit]
  split
  · split <;> simp [PendingCommitted]
  · exact h

theorem clear_pending (s : State) (h : PendingCommitted s) :
    PendingCommitted (clearFence s) := by
  unfold PendingCommitted
  intro hc he
  have hp := h (by simpa using hc) (by simpa using he)
  have hn : hasTerminationProof s = false := by
    simp [hasTerminationProof, hp.2.1]
  simpa [no_proof_no_durable_cleanup s hn, PendingCommitted] using hp

theorem release_pending (s : State) (h : PendingCommitted s) :
    PendingCommitted (releaseFence s) := by
  unfold PendingCommitted
  intro hc he
  have hp := h (by simpa using hc) (by simpa using he)
  have hn : hasTerminationProof s = false := by
    simp [hasTerminationProof, hp.2.1]
  simpa [releaseFence, no_proof_no_durable_cleanup s hn, hp.2.2.1] using hp

theorem operator_pending (s : State) (f : OperatorFacts) (h : PendingCommitted s) :
    PendingCommitted (operatorRecover s f) := by
  unfold operatorRecover
  split
  · rename_i hg
    apply clear_pending
    simpa [PendingCommitted, isSettled] using h
  · exact h

theorem step_pending (s : State) (e : Event) (h : PendingCommitted s) :
    PendingCommitted (step s e) := by
  cases e with
  | claim => exact claim_pending s h
  | commit eligible => exact commit_pending s eligible h
  | terminal t o out => exact terminal_pending s t o out h
  | idle t => exact idle_pending s t h
  | realExit t r => exact real_exit_pending s t r h
  | operator f => exact operator_pending s f h
  | clear => exact clear_pending s h
  | release => exact release_pending s h

theorem reachable_pending {s : State} (h : Reachable s) : PendingCommitted s := by
  induction h with
  | initial => simp [PendingCommitted, initial]
  | restartLost => simp [PendingCommitted, restartLost]
  | next _ e ih => exact step_pending _ e ih

theorem reachable_reap_retains_responsibility {s : State}
    (h : Reachable s) (hc : s.committed = true) (he : s.exitObserved = false) :
    s.matcher = true ∧ isSettled s = false ∧ s.fence = true ∧ s.localFence = true :=
  reachable_pending h hc he

end Recovery
