/- CTR-CWER-002/003. Refine "unpaused" and "same policy" across awaits.
   Epoch is identity of a local open interval, never wall time or a
   persisted authority. Policy observations exist only for this pass.
   Neither the WAL nor this proof attests an unobserved past managed bit. -/
namespace ConfirmationInterval

structure Policy where
  managed : Bool
  cap : Nat
  actor : Option Nat
  deriving DecidableEq

structure Local where
  epoch : Nat
  running : Bool
  continues : Bool
  ready : Bool

inductive Change | pause | resume | delay
open Change

def applyChange (s : Local) : Change → Local
  | pause => { s with epoch := s.epoch + 1, running := false }
  | resume => { s with epoch := s.epoch + 1, running := true }
  | delay => s

def allowed (e : Nat) (s : Local) :=
  s.epoch == e && s.running && s.continues && s.ready

def matchesPolicy (p q : Policy) : Bool :=
  p.managed == q.managed && p.cap == q.cap && p.actor == q.actor

-- The final Local sample is inside the append lock. Earlier positive
-- checks (even a check right after the third read) cannot replace it.
def publish (origin : Local) (prior : List Local) (locked : Local)
    (first : Policy) (samples : List Policy) (sameRevision : Bool) : Bool :=
  sameRevision && allowed origin.epoch origin && prior.all (allowed origin.epoch) &&
  samples.all (matchesPolicy first) && allowed origin.epoch locked

theorem lockedNow {a b : Local} {prior : List Local} {p : Policy}
    {ps : List Policy} {rev : Bool} (h : publish a prior b p ps rev = true) :
    rev = true ∧ b.epoch = a.epoch ∧ b.running = true ∧ b.continues = true ∧ b.ready = true := by
  simp only [publish, allowed, Bool.and_eq_true, beq_iff_eq] at h
  rcases h with ⟨⟨⟨⟨hr,_⟩,_⟩,_⟩,⟨⟨⟨he,hb⟩,hc⟩,hd⟩⟩
  exact ⟨hr, he, hb, hc, hd⟩

theorem stableBudget {a b : Local} {prior : List Local} {p q : Policy}
    {ps : List Policy} {rev : Bool} (h : publish a prior b p ps rev = true)
    (seen : q ∈ ps) : p = q := by
  have hp : ps.all (matchesPolicy p) = true := by
    simp only [publish, Bool.and_eq_true] at h
    exact h.1.2
  have he := List.all_eq_true.mp hp q seen
  cases p
  cases q
  simp [matchesPolicy] at he
  simp [he]

theorem previousStops {a b : Local} {prior : List Local} {p : Policy}
    {ps : List Policy} {rev : Bool} (h : publish a prior b p ps rev = true)
    (t : Local) (seen : t ∈ prior) : allowed a.epoch t = true := by
  simp only [publish, Bool.and_eq_true] at h
  exact List.all_eq_true.mp h.1.1.2 t seen

theorem forward (s : Local) (xs : List Change) :
    s.epoch ≤ (xs.foldl applyChange s).epoch := by
  induction xs generalizing s with
  | nil => exact Nat.le_refl _
  | cons x xs ih =>
    rw [List.foldl_cons]
    apply Nat.le_trans _ (ih _)
    cases x <;> simp [applyChange]

theorem noCrossing (s : Local) (xs : List Change) (prior : List Local)
    (p : Policy) (ps : List Policy) (rev : Bool) :
    publish s prior ((pause :: xs).foldl applyChange s) p ps rev = false := by
  apply Bool.eq_false_iff.mpr
  intro h
  have he := (lockedNow h).2.1
  have hf := forward (applyChange s pause) xs
  simp only [List.foldl_cons] at he
  rw [he] at hf
  simp [applyChange] at hf
  omega

theorem resumedNext (s : Local) (p : Policy) (n : Nat)
    (cont : s.continues = true) (ready : s.ready = true) :
    let next := applyChange (applyChange s pause) resume
    publish next [] next p (List.replicate n p) true = true := by
  simp [publish, allowed, applyChange, cont, ready, List.all_eq_true, List.mem_replicate, matchesPolicy]

end ConfirmationInterval
