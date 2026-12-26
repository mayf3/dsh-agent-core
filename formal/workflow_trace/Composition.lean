import Handoffs

namespace WTI

variable {K V : Type}

/-- A snapshot, selected using the enrolled root in the caller's authenticated
    domain. Snapshot identity binds the losslessly decoded manifest to pages.
    The independent data sources never come from the delivered table. -/
structure Cut (K V : Type) where
  resolve : Nat → Nat → K
  native : Native K V
  services : Deployment K V
  auth : Authority
  tag : Tag
  rank : K → Nat
  wire : List (List (K × V))
  arrived : List (List (K × V))
  events : List (Frame Tag (K × V))
  history : List Request
  receiptId : Nat
  finalGate : Gate

def result (c : Cut K V) := c.arrived.flatten

/-- The cut must be fixed, with FINAL admission fencing and no lost effects.
    Auth is an independent issuer and interlock, never a content producer. -/
structure Verified (c : Cut K V) : Prop where
  root : c.resolve c.tag.scope.tenant c.tag.scope.root = c.native.origin
  intent : c.native.origin = c.services.reserved
  workflow : Qualified c.native c.services .workflow
  core : Qualified c.native c.services .core
  harness : Qualified c.native c.services .harness
  closed : Fenced c.services
  proof : Checked (censusOf c.services) c.wire.flatten c.rank
  receipt : Delivered c.auth c.tag (K × V) c.wire c.arrived c.events c.history c.receiptId c.finalGate

variable {c : Cut K V}

theorem assembled (ok : Verified c) :
    Enrolled c.native (censusOf c.services) ∧ Checked (censusOf c.services) (result c) c.rank := by
  refine ⟨compose_sources ok.intent ok.workflow ok.core ok.harness ok.closed,?_⟩
  rw [result,eof_exact ok.receipt.received ok.receipt.eof]
  exact ok.proof

def finalLog (c : Cut K V) :=
  c.history ++ [Request.mk (.reader ⟨c.tag,.receipt⟩) c.receiptId]

/-- End-to-end judgment. For arbitrary finite receipts and arbitrary graphs
    the only rows are precisely the reachable native occurrences with their
    original values. Every output page and the distinct receipt were released
    through both independently authorized hops. -/
theorem four_service_exactness (ok : Verified c) :
    Has (result c) (c.resolve c.tag.scope.tenant c.tag.scope.root) ∧
    ((result c).map Prod.fst).Nodup ∧
    (∀ k v, (k,v) ∈ result c ↔ Reaches c.native k ∧ v = c.native.fact k) ∧
    (∀ i, i < c.wire.length → ∃ f ∈ c.events,
       f.offset = i ∧ f.tag = c.tag ∧ c.wire[i]? = some f.value ∧
       TwoHops c.auth (finalLog c) ⟨c.tag,.page i⟩ f.release) ∧
    TwoHops c.auth (finalLog c) ⟨c.tag,.receipt⟩ c.receiptId ∧
    ((finalLog c).map Request.serial).Nodup := by
  obtain ⟨registration,check⟩ := assembled ok
  refine ⟨?_,check.uniqueKey,local_checks_iff_native registration check,
    every_page_authorized ok.receipt,(authorized_receipt ok.receipt).1,
    (release_id_once ok.receipt.path).1⟩
  rw [ok.root,ok.intent]
  exact check.entry

theorem no_cross_root_extra (ok : Verified c) {k} (outside : ¬ Reaches c.native k) :
    ¬Has (result c) k := fun present =>
  outside (no_orphan (assembled ok).1 (assembled ok).2 present)

theorem physical_retries (ok : Verified c) {first next : K}
    (called : Reaches c.native first) (retried : Reaches c.native next) (distinct : first ≠ next) :
    (first,c.native.fact first) ∈ result c ∧ (next,c.native.fact next) ∈ result c ∧
    (first,c.native.fact first) ≠ (next,c.native.fact next) :=
  different_occurrences_preserved (assembled ok).1 (assembled ok).2 called retried distinct

theorem unresolved_source_rejects {u v : K}
    (gap : ¬Closed ((c.services.port (c.services.owner u)).state u v)) : ¬Verified c :=
  fun ok => gap (ok.closed u v)

/-- A real physical obligation must end with a witnessed confirmation.
    An authenticated refusal may also confirm the final disposition. No
    workflow-success claim follows from this per-slot result. -/
theorem every_action_confirmed (ok : Verified c) {u v : K} (reached : Reaches c.native u)
    (child : c.native.requiresChild u v) :
    let slot := c.services.port (c.services.owner u)
    slot.state u v = .settled ∧
    (slot.log u v).filter keepAction = [.reserve,.send,.confirm] := by
  have discipline : ∀ id, Qualified c.native c.services id := by
    intro id
    cases id
    · exact ok.workflow
    · exact ok.core
    · exact ok.harness
  have state : (c.services.port (c.services.owner u)).state u v = .settled :=
    ((assembled ok).1.atStep reached v).mp child
  have sequence := journal_order ((discipline (c.services.owner u)).discipline u v rfl)
  rw [state] at sequence
  exact ⟨state,sequence⟩

theorem no_authorized_receipt_no_verdict
    (denied : ∀ now, ¬Clearance c.auth ⟨.reader ⟨c.tag,.receipt⟩,c.receiptId⟩ now) : ¬Verified c := by
  intro ok
  apply no_clearance_no_send ok.receipt.path denied
  simp

/-- A session (or a tool's staged I/O) in its native ordinal order, including
    earlier generations and non-causal contextual rows required by the view.
    There is no assumption of a total chronological order across services. -/
def orderedRead [BEq K] (c : Cut K V) (keys : List K) :=
  keys.map (fun k => (result c).lookup k)

theorem whole_ordered_session [BEq K] [LawfulBEq K] (ok : Verified c) (keys : List K)
    (included : ∀ k ∈ keys, Reaches c.native k) :
    orderedRead c keys = keys.map (fun k => some (c.native.fact k)) := by
  obtain ⟨reg,check⟩ := assembled ok
  apply List.map_congr_left
  intro k mem
  have specified := local_checks_iff_native reg check k
  cases read : (result c).lookup k with
  | none =>
    have recorded := (specified _).mpr ⟨included k mem,rfl⟩
    have impossible := List.lookup_eq_none_iff.mp read _ recorded
    simp at impossible
  | some v =>
    obtain ⟨left,right,eq,_⟩ := List.lookup_eq_some_iff.mp read
    have pair : (k,v) ∈ result c := by rw [eq]; simp
    exact congrArg some ((specified v).mp pair).2

theorem repeat_same_cut {other : Cut K V} (one : Verified c) (two : Verified other)
    (source : c.services = other.services) : (result c).Perm (result other) := by
  have second := (assembled two).2
  rw [← source] at second
  exact two_verified_reads (assembled one).1 (assembled one).2 second

end WTI
