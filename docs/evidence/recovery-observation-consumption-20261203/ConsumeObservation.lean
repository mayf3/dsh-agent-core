import Observation
import PrimitiveCore.FiniteObservation

namespace DshRecoveryConsumer

open IngressComposition RecoveryObservation PrimitiveCore.Abstraction PrimitiveCore.FiniteObservation

/-- Use the archived DSH soundness predicate unchanged at the upstream interface. -/
theorem retained_phase_forces_abstention (read : Phase → Option Bool)
    (sound : Sound durable called read) : read (.terminal .unknown) = none :=
  collision_forces_abstention sound w2 w3 crash_witness.1 crash_witness.2

theorem retained_phase_cannot_decode_call : ¬ FactorsThrough durable called :=
  collision_prevents_query_factorization durable called w2 w3 crash_witness.1 crash_witness.2

def withEntryCount (trace : List Event) : Phase × Nat := (durable trace, (run empty trace).calls)

/-- Requires an authoritative invocation count for the same request. -/
theorem with_entry_count_can_decode_call : FactorsThrough withEntryCount called := by
  apply (fiberConstant_iff_factorsThrough withEntryCount called).mp
  intro first second same
  exact congrArg (fun v : Phase × Nat => v.2 != 0) same

def onUnknown (traces : List (List Event)) :=
  readFinite durable called traces (.terminal .unknown)

/-- Deleting W3 produces a locally unanimous sample which misclassifies W3.
    Adding W3 back reveals the conflict. Empty coverage is a third outcome. -/
theorem omitted_crash_is_counterexample :
    onUnknown [] = .noMatch ∧ onUnknown [w2] = .known false ∧
    durable w3 = .terminal .unknown ∧ called w3 = true ∧ onUnknown [w2, w3] = .conflict := by decide

inductive Window | beforeRouter | inRouter deriving DecidableEq
def traceOf : Window → List Event | .beforeRouter => w2 | .inRouter => w3
def windows : List Window := [.beforeRouter, .inRouter]
def fromJournal := readFinite (withEntryCount ∘ traceOf) (called ∘ traceOf) windows

/-- The enumerated domain here is exactly the two observed crash windows. -/
theorem journal_result_on_two_windows (seen : Phase × Nat) (value : Bool)
    (reported : fromJournal seen = .known value) (w : Window)
    (sameObservation : withEntryCount (traceOf w) = seen) : called (traceOf w) = value := by
  have covered : ∀ s : Window, (withEntryCount ∘ traceOf) s = seen → s ∈ windows := by
    intro s _
    cases s <;> simp [windows]
  exact known_sound_on_covered_fiber covered reported w sameObservation

theorem workflow_handle_forces_abstention (key : Handle) (read : WorkflowView → Option Bool)
    (sound : Sound (workflowView key) returnedNormally read) :
    read ⟨"admitted", "run_delivered", some key.val⟩ = none :=
  collision_forces_abstention sound RouterExit.returned RouterExit.unknownWithHandle rfl (by decide)

private def wire : Reading Bool → String
  | .noMatch => "noMatch" | .known true => "known/true"
  | .known false => "known/false" | .conflict => "conflict"

#eval IO.println s!"EMPTY|{wire (onUnknown [])}"
#eval IO.println s!"W2|{wire (onUnknown [w2])}"
#eval IO.println s!"W2+W3|{wire (onUnknown [w2,w3])}"
#eval IO.println s!"W2+journal|{wire (fromJournal (withEntryCount w2))}"
#eval IO.println s!"W3+journal|{wire (fromJournal (withEntryCount w3))}"
#print axioms retained_phase_forces_abstention
#print axioms retained_phase_cannot_decode_call
#print axioms with_entry_count_can_decode_call
#print axioms omitted_crash_is_counterexample
#print axioms journal_result_on_two_windows
#print axioms workflow_handle_forces_abstention

end DshRecoveryConsumer
