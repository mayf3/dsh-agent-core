import Recovery.Safety

namespace Recovery

/-- Conditional progress, not an assumed cleanup conclusion: the real callback
and successful exact registry cleanup execute the defined transition. -/
theorem trusted_exit_cleans (s : State) (hm : s.matcher = true)
    (hs : s.result = none) :
    let t := realExit s true true
    t.exitObserved = true ∧
    t.result = some ⟨s.parsed.map terminalOutcome |>.getD .terminatedWithoutOutcome, s.output⟩ ∧
    t.fence = false ∧ t.localFence = false ∧ t.matcher = false ∧ t.wins = s.wins + 1 := by
  cases hf : s.fence <;>
    simp [realExit, hm, hs, hf, settleOnce, isSettled, releaseFence, clearFence,
    canClear, hasTerminationProof, requiresRealExit]

theorem registry_failure_keeps_fence (s : State) (hm : s.matcher = true)
    (hs : s.result = none) :
    let t := realExit s true false
    t.exitObserved = true ∧ t.fence = s.fence ∧ t.localFence = s.localFence ∧
    t.cleanup = .blocked ∧
    t.result = some ⟨s.parsed.map terminalOutcome |>.getD .terminatedWithoutOutcome, s.output⟩ := by
  simp [realExit, hm, hs, settleOnce, isSettled]

theorem parsed_outcome_beats_exit_fallback (s : State) (hm : s.matcher = true)
    (hs : s.result = none) (o : Terminal) (hp : s.parsed = some o)
    (registry : Bool) :
    (realExit s true registry).result = some ⟨terminalOutcome o, s.output⟩ := by
  cases registry <;>
    simp [realExit, hm, hs, hp, settleOnce, isSettled]

theorem missing_parsed_outcome_never_fabricates_success (s : State)
    (hm : s.matcher = true) (hs : s.result = none) (hp : s.parsed = none)
    (registry : Bool) :
    (realExit s true registry).result = some ⟨.terminatedWithoutOutcome, s.output⟩ := by
  cases registry <;>
    simp [realExit, hm, hs, hp, settleOnce, isSettled]

def afterCommittedTerminalIdle (o : Terminal) (out : Nat) : State :=
  run initial [.claim, .commit true, .terminal true o out, .idle true]

theorem committed_terminal_idle_retains_every_responsibility (o : Terminal) (out : Nat) :
    let s := afterCommittedTerminalIdle o out
    s.matcher = true ∧ s.fence = true ∧ s.localFence = true ∧
    s.result = none ∧ s.wins = 0 ∧ s.parsed = some o ∧ s.output = out := by
  simp [afterCommittedTerminalIdle, run, step, initial, claim, commit,
    terminal, idle, isSettled]

theorem committed_terminal_idle_then_real_exit (o : Terminal) (out : Nat) :
    let s := realExit (afterCommittedTerminalIdle o out) true true
    s.result = some ⟨terminalOutcome o, out⟩ ∧ s.wins = 1 ∧
    s.fence = false ∧ s.localFence = false ∧ s.exitObserved = true := by
  simp [afterCommittedTerminalIdle, run, step, initial, claim, commit,
    terminal, idle, realExit, settleOnce, releaseFence, clearFence,
    canClear, hasTerminationProof, requiresRealExit, isSettled]

theorem precommit_idle_settles_without_child_exit (o : Terminal) (out : Nat) :
    let s := run initial [.claim, .terminal true o out, .idle true]
    s.result = some ⟨terminalOutcome o, out⟩ ∧ s.exitObserved = false ∧
    s.fence = false ∧ s.localFence = false ∧ s.wins = 1 := by
  simp [run, step, initial, claim, terminal, idle, settleOnce,
    releaseFence, clearFence, canClear, hasTerminationProof, requiresRealExit, isSettled]

theorem run_preserves_winner (s : State) (r : Result) (h : s.result = some r)
    (events : List Event) :
    (run s events).result = some r ∧ (run s events).wins = s.wins := by
  induction events generalizing s with
  | nil => simp [run, h]
  | cons e es ih =>
    have hstep := step_preserves_winner s r h e
    have hrest := ih (step s e) hstep.1
    simpa [run, List.foldl, hstep.2] using hrest

end Recovery
