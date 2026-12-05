import Ingress

/- The observation is what a recovery decision is allowed to read.
   The domain may itself be the set of reachable histories. -/
namespace RecoveryObservation

universe u v

/-- A fact can be decided from an observation precisely when it is constant
    among histories with that observation. This statement concerns logical
    identifiability. It supplies no algorithm for deciding the predicate. -/
theorem factors_iff_agreement {H : Type u} {O : Type v}
    (observe : H → O) (fact : H → Prop) :
    (∃ read : O → Prop, ∀ h, read (observe h) ↔ fact h) ↔
    (∀ a b, observe a = observe b → (fact a ↔ fact b)) := by
  constructor
  · rintro ⟨read, correct⟩ a b equal
    rw [← correct a, ← correct b, equal]
  · intro agrees
    refine ⟨fun o => ∃ h, observe h = o ∧ fact h, ?_⟩
    intro h
    exact ⟨fun ⟨a, eq, yes⟩ => (agrees a h eq).mp yes,
      fun yes => ⟨h, rfl, yes⟩⟩

/-- none means the reader declines to assert either value. -/
def Sound {H : Type u} {O : Type v} (observe : H → O) (fact : H → Bool)
    (read : O → Option Bool) : Prop :=
  ∀ h value, read (observe h) = some value → value = fact h

theorem differing_facts_force_unknown {H : Type u} {O : Type v}
    {observe : H → O} {fact : H → Bool} {read : O → Option Bool}
    (sound : Sound observe fact read) (a b : H)
    (equal : observe a = observe b) (different : fact a ≠ fact b) :
    read (observe a) = none := by
  cases result : read (observe a) with
  | none => rfl
  | some value =>
    have left := sound a value result
    have right := sound b value (equal ▸ result)
    exact False.elim (different (left.symm.trans right))

open IngressComposition

def w2 : List Event := [.submit, .restart]
def w3 : List Event := [.submit, .invokeOwner, .restart]

/-- The in-flight marker and the invocation counter are invisible in the
    persisted phase. The two concrete fixtures also compare entire records. -/
def durable (trace : List Event) : Phase :=
  match (run empty trace).phase with
  | .inFlight => .reserved
  | phase => phase

def called (trace : List Event) : Bool := (run empty trace).calls != 0

theorem crash_witness : durable w2 = durable w3 ∧ called w2 ≠ called w3 := by decide

theorem crash_phase_cannot_classify_call :
    ¬ ∃ read : Phase → Prop, ∀ trace, read (durable trace) ↔ called trace = true := by
  intro classifier
  have agrees := (factors_iff_agreement durable (fun t => called t = true)).mp classifier
  have contradiction := (agrees w2 w3 crash_witness.1).mpr (by decide)
  exact Bool.noConfusion contradiction

theorem crash_phase_requires_unknown (read : Phase → Option Bool) (hs : Sound durable called read) :
    read (.terminal .unknown) = none :=
  differing_facts_force_unknown hs w2 w3 crash_witness.1 crash_witness.2

/-- A blind rule must pick the same increment (zero or one fresh call) in
    both histories. Hitting one invocation in each history is impossible. -/
theorem blind_retry_cannot_ensure_one (retry : Phase → Bool) :
    ¬ ∀ t ∈ [w2, w3], (run empty t).calls + (retry (durable t)).toNat = 1 := by
  intro exactOne
  have a := exactOne w2 (by simp)
  have b := exactOne w3 (by simp)
  change 0 + (retry (.terminal .unknown)).toNat = 1 at a
  change 1 + (retry (.terminal .unknown)).toNat = 1 at b
  omega

/-- Data present in the two observed accepted-router scenarios only. -/
inductive Report | delivered | unknown deriving DecidableEq
def summaryFields (_ : Report) : Nat × Nat := (200, 1)
def deliveryReported : Report → Bool | .delivered => true | .unknown => false

theorem http_and_count_require_unknown (read : Nat × Nat → Option Bool)
    (hs : Sound summaryFields deliveryReported read) : read (200, 1) = none :=
  differing_facts_force_unknown hs Report.delivered Report.unknown rfl (by decide)

theorem reading_outcome_field_is_sufficient :
    Sound id deliveryReported (fun field => some (deliveryReported field)) := by
  intro h value eq
  exact (Option.some.inj eq).symm

inductive RouterExit | returned | unknownWithHandle | unknownWithoutHandle
def returnedNormally : RouterExit → Bool | .returned => true | _ => false

/-- Production adapter + engine fields on the three exercised branches.
    The readback handle is opaque. A lookup using it is a further observation. -/
abbrev Handle := { name : String // name ≠ "" }
structure WorkflowView where
  action : String
  event : String
  handle : Option String

def workflowView (key : Handle) : RouterExit → WorkflowView
  | .returned | .unknownWithHandle => ⟨"admitted", "run_delivered", some key.val⟩
  | .unknownWithoutHandle => ⟨"needs_review", "delivery_failed", none⟩

theorem workflow_fields_cannot_confirm_normal_return
    (key : Handle) (read : WorkflowView → Option Bool)
    (hs : Sound (workflowView key) returnedNormally read) :
    read ⟨"admitted", "run_delivered", some key.val⟩ = none :=
  differing_facts_force_unknown hs RouterExit.returned RouterExit.unknownWithHandle rfl (by decide)

private def workflowRow (name : String) (branch : RouterExit) : IO Unit := do
  let v := workflowView ⟨"turn:fixture", by decide⟩ branch
  IO.println s!"{name}|{v.action}|{v.event}|{v.handle.getD "none"}|{returnedNormally branch}"

private def phaseText : Phase → String
  | .absent => "absent" | .reserved | .inFlight => "reserved"
  | .terminal .unknown => "outcome_unknown" | .terminal .delivered => "delivered"
  | .terminal .refused => "failed_no_admission"

#eval IO.println s!"W2|{phaseText (durable w2)}|{(run empty w2).calls}"
#eval IO.println s!"W3|{phaseText (durable w3)}|{(run empty w3).calls}"
#eval IO.println s!"default|{(summaryFields .delivered).1}|{(summaryFields .delivered).2}|{deliveryReported .delivered}"
#eval IO.println s!"overflow|{(summaryFields .unknown).1}|{(summaryFields .unknown).2}|{deliveryReported .unknown}"
#eval workflowRow "returned" .returned
#eval workflowRow "unknownWithHandle" .unknownWithHandle
#eval workflowRow "unknownWithoutHandle" .unknownWithoutHandle

#print axioms factors_iff_agreement
#print axioms differing_facts_force_unknown
#print axioms crash_witness
#print axioms crash_phase_cannot_classify_call
#print axioms crash_phase_requires_unknown
#print axioms blind_retry_cannot_ensure_one
#print axioms http_and_count_require_unknown
#print axioms reading_outcome_field_is_sufficient
#print axioms workflow_fields_cannot_confirm_normal_return

end RecoveryObservation
