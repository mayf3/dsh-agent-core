/- The unit of debt is one later sweep, not an attempt, business effect, or durable wake.
   Tick represents both the timer and an explicit poll. Begin precedes every collaborator.
   Finish releases the sole owner on success, logged failure or rejected promise. -/
namespace CorePoll

inductive Phase | idle | armed | reading | owed | draining | stopped
  deriving DecidableEq, Repr
inductive Event | kick | tick | beginSweep | finish | stop | start
  deriving DecidableEq, Repr
open Phase Event

def step : Phase → Event → Phase
  | stopped, start => idle
  | idle, kick | idle, tick | owed, finish => armed
  | armed, beginSweep => reading
  | reading, kick => owed
  | reading, finish => idle
  | draining, finish | idle, stop => stopped
  | armed, stop | reading, stop | owed, stop => draining
  | p, _ => p

def reserved : Phase → Nat
  | idle | stopped => 0
  | _ => 1
def grant : Phase → Event → Nat
  | idle, kick | idle, tick | owed, finish => 1
  | _, _ => 0
def release : Phase → Event → Nat
  | reading, finish | owed, finish | draining, finish => 1
  | _, _ => 0

theorem balance (p : Phase) (e : Event) :
    reserved (step p e) + release p e = reserved p + grant p e := by
  cases p <;> cases e <;> decide

def run (p : Phase) (es : List Event) := es.foldl step p
def count (f : Phase → Event → Nat) : Phase → List Event → Nat
  | _, [] => 0
  | p, e :: es => f p e + count f (step p e) es

theorem serial (p : Phase) (events : List Event) :
    reserved (run p events) + count release p events = reserved p + count grant p events ∧
    reserved (run p events) ≤ 1 := by
  constructor
  · induction events generalizing p with
    | nil => simp [count, run]
    | cons e es ih =>
      have h := (ih (step p e))
      have b := balance p e
      change reserved (run (step p e) es) + (release p e + count release (step p e) es) =
        reserved p + (grant p e + count grant (step p e) es)
      omega
  · cases run p events <;> decide

def signals : List Bool → List Event
  | [] => []
  | b :: bs => (if b then kick else tick) :: signals bs

theorem coalesce (bs : List Bool) :
    run (step reading kick) (signals bs) = owed ∧
    count grant (step reading kick) (signals bs) = 0 := by
  induction bs with
  | nil => decide
  | cons b bs ih => cases b <;> simpa only [run, signals, List.foldl_cons, count, step, grant, Bool.false_eq_true, if_false, ↓reduceIte, Nat.zero_add] using ih

theorem oneLaterSweep (bs : List Bool) :
    let pending := run (step reading kick) (signals bs)
    run pending [finish, beginSweep, finish] = idle ∧
      count grant pending [finish, beginSweep, finish] = 1 ∧
      run pending [finish, beginSweep] = reading := by
  dsimp only
  rw [(coalesce bs).1]
  decide

def Closed (p : Phase) := p = draining ∨ p = stopped
theorem noRestart (p : Phase) (es : List Event) (hs : start ∉ es) :
    Closed (step p stop) → Closed (run (step p stop) es) ∧
    count grant (step p stop) es = 0 := by
  generalize step p stop = q
  induction es generalizing q with
  | nil => exact fun h => ⟨h, rfl⟩
  | cons e es ih =>
    intro h
    have ne : e ≠ start := fun he => hs (by simp [he])
    have transition : Closed (step q e) ∧ grant q e = 0 := by
      rcases h with rfl | rfl <;> cases e <;> simp_all [step, Closed, grant]
    have tail := ih (fun hmem => hs (List.mem_cons_of_mem e hmem)) (step q e) transition.1
    exact ⟨tail.1, by simp [count, transition.2, tail.2]⟩

-- Legacy nested finally consumed a kick without creating another sweep.
def legacy (p : Phase) (e : Event) :=
  if p = owed ∧ e = finish then idle else step p e
theorem lost : [tick, beginSweep, kick, finish].foldl legacy idle = idle ∧
    run idle [tick, beginSweep, kick, finish] = armed := by decide

def phaseLabel : Phase → String
  | idle => "idle" | armed => "armed" | reading => "reading"
  | owed => "owed" | draining => "draining" | stopped => "stopped"
def eventLabel : Event → String
  | kick => "kick" | tick => "tick" | beginSweep => "begin" | finish => "finish"
  | stop => "stop" | start => "start"

def table : IO Unit := do
  for p in [idle, armed, reading, owed, draining, stopped] do
    for e in [kick, tick, beginSweep, finish, stop, start] do
      IO.println s!"STEP {phaseLabel p} {eventLabel e} {phaseLabel (step p e)}"

#print axioms balance
#print axioms serial
#print axioms coalesce
#print axioms oneLaterSweep
#print axioms noRestart
#print axioms lost

end CorePoll

def main : IO Unit := CorePoll.table
