import Std

/- One authorized (callerPrincipalId, requestId) during one record lifetime.
   reserved and inFlight have the same durable projection. The latter is a
   ghost observation of a Router invocation; it introduces no durable state.
   Single owner of the fresh reservation, serialized store operations, and
   successful durable writes are premises. The call counter describes Router
   invocation, not admission, execution, delivery to a human or business AC. -/
namespace IngressComposition

inductive Terminal | delivered | refused | unknown deriving DecidableEq, Repr
inductive Phase | absent | reserved | inFlight | terminal (outcome : Terminal)
  deriving DecidableEq, Repr
inductive Event | submit | differentPayload | invokeOwner | settle (outcome : Terminal) | restart
  deriving Repr
structure State where
  phase : Phase
  calls : Nat
  deriving DecidableEq, Repr

def empty : State := ⟨.absent, 0⟩

/-- A different-payload event is a conflicting retry of an existing key; a
    new payload on an absent key is a fresh submit. Concurrent same-payload
    duplicates stutter until the owner completes. An unresolved orphan can
    use restart's same reserved→unknown projection. -/
def step (s : State) (event : Event) : State :=
  match s.phase, event with
  | .absent, .submit => ⟨.reserved, s.calls⟩
  | .reserved, .invokeOwner => ⟨.inFlight, s.calls + 1⟩
  | .inFlight, .settle outcome => ⟨.terminal outcome, s.calls⟩
  | .reserved, .restart | .inFlight, .restart => ⟨.terminal .unknown, s.calls⟩
  | _, _ => s

def run (s : State) : List Event → State
  | [] => s
  | e::rest => run (step s e) rest

def cap : Phase → Nat
  | .absent | .reserved => 0
  | _ => 1

theorem preserved_per_step (s : State) (e : Event) (h : s.calls ≤ cap s.phase) :
    (step s e).calls ≤ cap (step s e).phase := by
  obtain ⟨p,c⟩ := s
  cases p <;> cases e <;> simp_all [cap, step]

theorem bounded_history (s : State) (h : s.calls ≤ cap s.phase) (trace : List Event) :
    (run s trace).calls ≤ cap (run s trace).phase := by
  induction trace generalizing s with
  | nil => exact h
  | cons e rest ih => exact ih (step s e) (preserved_per_step s e h)

theorem retained_key_at_most_one_router_call (trace : List Event) : (run empty trace).calls ≤ 1 := by
  have h := bounded_history empty (by decide) trace
  have lim (p : Phase) : cap p ≤ 1 := by cases p <;> simp [cap]
  exact Nat.le_trans h (lim _)

theorem terminal_replay_zero_calls (outcome : Terminal) (calls : Nat) (trace : List Event) :
    run ⟨.terminal outcome, calls⟩ trace = ⟨.terminal outcome,calls⟩ := by
  induction trace with
  | nil => rfl
  | cons e trace ih => cases e <;> exact ih

theorem crash_windows_merge (calls : Nat) :
    step ⟨.reserved, calls⟩ .restart = ⟨.terminal .unknown,calls⟩ ∧
    step ⟨.inFlight, calls⟩ .restart = ⟨.terminal .unknown,calls⟩ := ⟨rfl,rfl⟩

theorem payload_conflict_never_invokes (s : State) : step s .differentPayload = s := by
  obtain ⟨p,c⟩ := s
  cases p <;> rfl

/-- Only an eligible terminal may be evicted. Keep the *global* ghost count
    across the reset to exhibit the end of the at-most-once window. -/
def evictEligible (s : State) (eligible : Bool) : State :=
  match s.phase with
  | .terminal _ => if eligible then ⟨.absent,s.calls⟩ else s
  | _ => s

theorem after_eviction_same_key_can_call_again :
    let first := run empty [.submit,.invokeOwner,.settle .delivered]
    (run (evictEligible first true) [.submit,.invokeOwner]).calls = 2 := by decide

#print axioms preserved_per_step
#print axioms bounded_history
#print axioms retained_key_at_most_one_router_call
#print axioms terminal_replay_zero_calls
#print axioms crash_windows_merge
#print axioms payload_conflict_never_invokes
#print axioms after_eviction_same_key_can_call_again

private def wire (s : State) : String := (match s.phase with
  | .absent => "absent" | .reserved | .inFlight => "reserved"
  | .terminal .unknown => "outcome_unknown" | .terminal .delivered => "delivered"
  | .terminal .refused => "failed_no_admission") ++ "/" ++ toString s.calls

def vectors : IO Unit := do
  let reserved := step empty .submit
  let invoked := step reserved .invokeOwner
  let delivered := step invoked (.settle .delivered)
  for (name,s) in [("W1",step empty .restart),("W2",step reserved .restart),
      ("W3",step invoked .restart),("W4",step invoked .restart),("W5",step delivered .restart)] do
    IO.println s!"ROW|{name}|{wire s}"
  for (name,s) in [("delivered",delivered),("refused",step invoked (.settle .refused)),
      ("unknown",step invoked .restart)] do
    IO.println s!"ROW|replay/{name}|{wire (run s [.submit,.differentPayload,.invokeOwner,.restart])}"
  IO.println s!"ROW|expiry|{wire (run (evictEligible delivered true) [.submit,.invokeOwner,.settle .delivered])}"
end IngressComposition

def main : IO Unit := IngressComposition.vectors
