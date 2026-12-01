import Recovery.Lifecycle

namespace Recovery

/-- The production store mints opaque unique handles bound to this subject.
Identity integrity is an explicit input boundary; no caller chooses a handle. -/
structure Subject where
  agent : Nat
  generation : Nat
  handle : Nat
  epoch : Nat
  deriving DecidableEq, Repr

abbrev World := Subject → State

def updateExact (world : World) (selected : Subject) (event : Event) : World :=
  fun subject => if subject = selected then step (world selected) event else world subject

theorem other_subject_unchanged (world : World) (selected other : Subject)
    (event : Event) (h : other ≠ selected) :
    updateExact world selected event other = world other := by
  simp [updateExact, h]

theorem other_generation_unchanged (world : World) (selected other : Subject)
    (event : Event) (h : other.generation ≠ selected.generation) :
    updateExact world selected event other = world other := by
  apply other_subject_unchanged
  intro he
  exact h (congrArg Subject.generation he)

theorem other_handle_unchanged (world : World) (selected other : Subject)
    (event : Event) (h : other.handle ≠ selected.handle) :
    updateExact world selected event other = world other := by
  apply other_subject_unchanged
  intro he
  exact h (congrArg Subject.handle he)

/-- visible is the effective authority projection, not the set of raw UNKNOWNs.
This theorem does not prescribe administrative abandonment/new-lineage policy. -/
def effectiveBlocker (world : World) (visible : Subject → Bool) (s : Subject) : Bool :=
  visible s && (world s).fence

theorem other_effective_blocker_retained (world : World) (visible : Subject → Bool)
    (selected other : Subject) (event : Event) (hne : other ≠ selected)
    (h : effectiveBlocker world visible other = true) :
    effectiveBlocker (updateExact world selected event) visible other = true := by
  simpa [effectiveBlocker, other_subject_unchanged world selected other event hne] using h

end Recovery
