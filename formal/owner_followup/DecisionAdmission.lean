import DispositionGate

/-!
Restricted Owner follow-up, CTR-OF-003, 006 and 007. Identifiers in this
model are opaque equality tokens, not sequential versions to be inferred.
No assumptions about the contents of a model message grant authority.
-/
set_option warningAsError true

namespace OwnerDecision
open OwnerFollowupDisposition

structure CaseRef where
  workflow : Nat
  visit : Nat
  caseId : Nat
  owner : Nat
  command : Nat
  stateVersion : Nat
  deriving DecidableEq, Repr

structure Binding where
  revision : Nat
  draftDigest : Nat
  deriving DecidableEq, Repr

structure Snapshot where
  ref : CaseRef
  decision : Binding
  -- True only after a successful new lookup for this write, after detail.
  freshlyRead : Bool
  -- Service evidence references are locators. They do not prove necessity.
  referencesPresent : Bool
  knownEvidenceGap : Bool
  deriving DecidableEq, Repr

structure Attempt where
  basis : CaseRef
  proposed : Option Binding
  current : Option Snapshot
  gate : ActionInput
  exclusivePath : Bool
  outstanding : Bool
  deriving DecidableEq, Repr

/-- The only output authorizing a submission is the current service binding.
A broker attempt does not create a human question or certify delivery. -/
def prepare (a : Attempt) : Option Binding := do
  if a.outstanding || a.exclusivePath then none
  else
    let s ← a.current
    if !s.freshlyRead || s.ref ≠ a.basis then none
    else if !s.referencesPresent || s.knownEvidenceGap then none
    else if a.proposed ≠ some s.decision then none
    else if (evaluateAutoEscalate a.gate).ok then some s.decision
    else none

def eligible (i : ActionInput) : Prop :=
  i.cohort = .managed ∧ i.hasAccess = true ∧ i.status = .ownerPending ∧
  i.gapPresent = false ∧ i.now < i.deadline ∧ i.routed = true ∧
  i.classification = .personalDecision ∧ i.forbiddenTriggerOnly = false ∧
  i.dispositionRefValid = true ∧ i.questionValid = true ∧ i.recipientActive = true

theorem inherited_gate_complete (i : ActionInput) (h : eligible i) :
    (evaluateAutoEscalate i).ok = true := by
  rcases h with ⟨c, ac, st, g, d, r, k, t, v, q, p⟩
  simp [evaluateAutoEscalate, c, ac, st, g, Nat.not_le.mpr d, r, k, t, v, q, p]

/-- Necessary AND sufficient. Includes a preservation guarantee for good cases. -/
theorem prepare_exact (a : Attempt) (b : Binding) :
    prepare a = some b ↔
      a.outstanding = false ∧ a.exclusivePath = false ∧ eligible a.gate ∧
      a.proposed = some b ∧ a.current = some ⟨a.basis, b, true, true, false⟩ := by
  constructor
  · intro h
    cases hs : a.current with
    | none => simp [prepare, hs] at h
    | some s =>
      by_cases hg : (evaluateAutoEscalate a.gate).ok = true
      · have he : eligible a.gate :=
          auto_escalate_ok_requires_all_managed_personal_decision_gates a.gate hg
        simp [prepare, hs, hg] at h
        rcases h with ⟨⟨o, e⟩, ⟨f, r⟩, ⟨v, g⟩, p, d⟩
        exact ⟨o, e, he, d ▸ p, by cases s; simp_all⟩
      · simp [prepare, hs, hg] at h
  · rintro ⟨o, e, he, p, s⟩
    simp [prepare, o, e, s, p, inherited_gate_complete _ he]

theorem old_question_never_sent (a : Attempt) (s : Snapshot)
    (hs : a.current = some s) (changed : a.proposed ≠ some s.decision) :
    prepare a = none := by
  cases ht : prepare a with
  | none => rfl
  | some b =>
    obtain ⟨_, _, _, p, eq⟩ := (prepare_exact a b).mp ht
    rw [hs] at eq
    cases Option.some.inj eq
    contradiction

theorem unknown_stops_new_attempt (a : Attempt) (h : a.outstanding = true) :
    prepare a = none := by simp [prepare, h]

/-- Owner custody is read independently of any attempted mutation. A full
handoff requires a bound service obligation and a concrete next check. -/
inductive NextCheck where
  | reviewOrBind | restoreAuthority | reconcile
  deriving DecidableEq, Repr

structure Responsibility where
  ref : CaseRef
  deadline : Nat
  missing : List Nat
  priorOperation : Option Nat
  next : NextCheck
  deriving DecidableEq, Repr

inductive Evidence where
  | withheld
  | rejected
  | unknown
  | acknowledged
  | serviceRead (ref : CaseRef) (status : DetailStatus)
  deriving DecidableEq, Repr

inductive Result where
  | owner (r : Responsibility)
  | unclosed
  | reconcileOriginal
  | requested
  deriving DecidableEq, Repr

def retain (ref : CaseRef) (record : Option Responsibility) : Result :=
  match record with
  | some r => if r.ref = ref ∧ r.missing ≠ [] then .owner r else .unclosed
  | none => .unclosed

/-- The reference supplied to this stage is the new expected service identity,
including its state version. A source observed elsewhere cannot be spliced in. -/
def observe (expected : CaseRef) (record : Option Responsibility) : Evidence → Result
  | .unknown => .reconcileOriginal
  | .acknowledged => .reconcileOriginal
  | .serviceRead actual .humanRequired =>
      if actual = expected then .requested else .unclosed
  | .serviceRead _ _ => .unclosed
  | .withheld | .rejected => retain expected record

theorem request_iff_current_read (ref : CaseRef) (r : Option Responsibility) (e : Evidence) :
    observe ref r e = .requested ↔ e = .serviceRead ref .humanRequired := by
  have nr : retain ref r ≠ .requested := by
    cases r with
    | none => simp [retain]
    | some _ => simp only [retain]; split <;> simp
  cases e with
  | serviceRead actual status => cases status <;> simp [observe]
  | _ => simp [observe, nr]

theorem rejected_or_withheld_keeps_case (ref : CaseRef) (r : Responsibility)
    (bound : r.ref = ref) (gap : r.missing ≠ []) :
    observe ref (some r) .rejected = .owner r ∧
    observe ref (some r) .withheld = .owner r := by
  simp [observe, retain, bound, gap]

theorem no_invented_handoff (ref : CaseRef) (r : Option Responsibility)
    (noRecord : ∀ x, r = some x → x.ref ≠ ref ∨ x.missing = []) :
    observe ref r .rejected = .unclosed ∧ observe ref r .withheld = .unclosed := by
  cases r with
  | none => simp [observe, retain]
  | some x =>
    rcases noRecord x rfl with other | gap
    · simp [observe, retain, other]
    · simp [observe, retain, gap]

theorem ack_or_unknown_needs_reconciliation (ref : CaseRef) (r : Option Responsibility) :
    observe ref r .acknowledged = .reconcileOriginal ∧
    observe ref r .unknown = .reconcileOriginal := by
  exact ⟨rfl, rfl⟩

end OwnerDecision
