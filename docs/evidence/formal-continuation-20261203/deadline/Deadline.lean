import Std

/- Positive integers that arrived *exactly* as the JS Number supplied to the timer.
   The result is a configured timer delay, not an OS/Node wall-clock guarantee. -/
namespace NotificationDeadline

def maxDelay : Nat := 2^31 - 1

def effective (n : Nat) : Nat := if 0 < n ∧ n ≤ maxDelay then n else 1

theorem within_range_exact (n : Nat) (pos : 0 < n) (bounded : n ≤ maxDelay) :
    effective n = n := by simp [effective, pos, bounded]

theorem above_range_falls_to_one (n : Nat) (overflow : maxDelay < n) :
    effective n = 1 := by simp [effective, Nat.not_le_of_lt overflow]

theorem faithful_iff (n : Nat) (pos : 0 < n) :
    effective n = n ↔ n ≤ maxDelay := by
  constructor
  · intro eq
    by_cases h : n ≤ maxDelay
    · exact h
    · have one : n = 1 := eq.symm.trans (above_range_falls_to_one n (Nat.lt_of_not_ge h))
      rw [one]
      decide
  · exact within_range_exact n pos

theorem early_threshold_witness (n : Nat) (overflow : maxDelay < n) :
    ∃ t, effective n ≤ t ∧ t < n := by
  refine ⟨1, ?_, ?_⟩
  · simp [above_range_falls_to_one n overflow]
  · exact Nat.lt_of_le_of_lt (by decide : 1 ≤ maxDelay) overflow

theorem boundary_changes : effective (2^31 - 1) = 2147483647 ∧ effective (2^31) = 1 := by decide

inductive Reply | accepted | refused | ambiguous deriving DecidableEq
inductive Event | deadline | router (reply : Reply) deriving DecidableEq

structure Race where
  winner : Option Event := none
  late : Nat := 0
  deriving DecidableEq

-- A single JS Promise settles at most once. late counts callbacks that arrive
-- after the timer won. Winning publishes a descriptor; actual persistence needs
-- a successful store.settle. Both possible serializations are allowed.
def step (s : Race) (event : Event) : Race :=
  match s.winner, event with
  | none, _ => {s with winner := some event}
  | some .deadline, .router _ => {s with late := s.late + 1}
  | _, _ => s

def run (s : Race) : List Event → Race
  | [] => s
  | e :: es => run (step s e) es

theorem step_retains (e next : Event) (n : Nat) :
    (step ⟨some e,n⟩ next).winner = some e := by
  cases e <;> cases next <;> rfl

theorem settled_retains_winner (e : Event) (trace : List Event) (n : Nat) :
    (run ⟨some e,n⟩ trace).winner = some e := by
  induction trace generalizing n with
  | nil => rfl
  | cons next rest ih =>
    cases e <;> cases next <;> exact ih _

theorem first_event_wins (first : Event) (rest : List Event) :
    (run {} (first :: rest)).winner = some first := by
  apply settled_retains_winner

theorem both_tie_orders (r : Reply) :
    run {} [.deadline, .router r] = ⟨some .deadline,1⟩ ∧
    run {} [.router r, .deadline] = ⟨some (.router r),0⟩ := ⟨rfl,rfl⟩

#print axioms within_range_exact
#print axioms above_range_falls_to_one
#print axioms faithful_iff
#print axioms early_threshold_witness
#print axioms boundary_changes
#print axioms step_retains
#print axioms settled_retains_winner
#print axioms first_event_wins
#print axioms both_tie_orders

def encoded (s : Race) : String :=
  (match s.winner with
   | none => "reserved/-/0"
   | some .deadline => "outcome_unknown/router_deadline/200"
   | some (.router .accepted) => "delivered/-/200"
   | some (.router .refused) => "failed_no_admission/-/404"
   | some (.router .ambiguous) => "outcome_unknown/router_error/200") ++ "/" ++ toString s.late

def vectors : IO Unit := do
  for n in [1,300000,2147483647,2147483648] do
    IO.println s!"DELAY|{n}|{effective n}"
    for (name,r) in [("accepted",Reply.accepted), ("refused",Reply.refused), ("ambiguous",Reply.ambiguous)] do
      for (order,es) in [("deadline-first",[Event.deadline,.router r]),("router-first",[.router r,.deadline])] do
        IO.println s!"RACE|{n}/{name}/{order}|{encoded (run {} es)}"

end NotificationDeadline

def main : IO Unit := NotificationDeadline.vectors
