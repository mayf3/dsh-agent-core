import Closure

/- One slot per *physical* occurrence, never per logical tool identifier. A
   retry uses a fresh slot. A lost reply can be reconciled, never resent.
   These steps describe evidence obligations, not necessarily a new HTTP
   send for each event. For a transactional row the two stages can commit
   atomically. An explicit refusal is an outcome with its own evidence. -/
namespace WTI

inductive Producer where
  | workflow | core | harness
  deriving DecidableEq, Repr

inductive Phase where
  | empty | reserved | sent | uncertain | settled
  deriving DecidableEq, Repr

inductive Op where
  | reserve | send | lose | confirm | observe
  deriving DecidableEq, Repr

/-- A sequential prefix with at most one irreversible action per physical key.
    Read-only reconciliation and restart may leave the slot unchanged. -/
inductive Journal : List Op → Phase → Prop where
  | empty : Journal [] .empty
  | reserve {xs} : Journal xs .empty → Journal (xs ++ [.reserve]) .reserved
  | send {xs} : Journal xs .reserved → Journal (xs ++ [.send]) .sent
  | lose {xs} : Journal xs .sent → Journal (xs ++ [.lose]) .uncertain
  | confirm {xs s} : Journal xs s → (s = .sent ∨ s = .uncertain) →
      Journal (xs ++ [.confirm]) .settled
  | observe {xs s} : Journal xs s → Journal (xs ++ [.observe]) s

def projected : Phase → List Op
  | .empty => []
  | .reserved => [.reserve]
  | .sent => [.reserve,.send]
  | .uncertain => [.reserve,.send]
  | .settled => [.reserve,.send,.confirm]

def keepAction (op : Op) : Bool := op != .observe && op != .lose

theorem journal_order {xs s} (p : Journal xs s) :
    xs.filter keepAction = projected s := by
  induction p with
  | empty => rfl
  | confirm _ steps ih =>
    rcases steps with rfl | rfl <;> rw [List.filter_append,ih] <;> rfl
  | reserve _ ih | send _ ih | lose _ ih | observe _ ih =>
    simp only [List.filter_append,ih]
    simp [keepAction,projected]

theorem no_blind_resend {xs s} (p : Journal xs s) : xs.count .send ≤ 1 := by
  have same : (xs.filter keepAction).count .send = xs.count .send := by
    induction xs with
    | nil => rfl
    | cons a as ih =>
      cases a <;> simp_all [List.filter_cons,List.count_cons,keepAction]
  rw [← same,journal_order p]
  cases s <;> decide

def Closed (s : Phase) := s = .empty ∨ s = .settled

theorem unresolved_prevents_seal {s} (openSlot : s = Phase.reserved ∨ s = .sent ∨ s = .uncertain) :
    ¬Closed s := by
  rcases openSlot with rfl | rfl | rfl <;> simp [Closed]

theorem seal_matches_physical {xs s} (p : Journal xs s) (closed : Closed s) :
    Op.send ∈ xs ↔ s = .settled := by
  have retained : Op.send ∈ xs.filter keepAction ↔ Op.send ∈ xs := by
    simp [keepAction]
  rw [← retained,journal_order p]
  rcases closed with rfl | rfl <;> simp [projected]

/-- Each custodian covers only its own admitted actions. A keyed obligation
    names one physical child. Parallel edges with identical endpoints have
    different occurrence keys. Native bytes come from independent custody. -/
structure Port (K V : Type) where
  log : K → K → List Op
  state : K → K → Phase
  captured : K → V

structure Deployment (K V : Type) where
  owner : K → Producer
  port : Producer → Port K V
  reserved : K

variable {K V : Type} {n : Native K V} {d : Deployment K V}

def censusOf (a : Deployment K V) : Native K V where
  origin := a.reserved
  requiresChild u v := (a.port (a.owner u)).state u v = .settled
  fact k := (a.port (a.owner k)).captured k

/-- Explicit trust boundary per native source. The origin, protection from
    birth, truthful append-only records and an independent dispatch witness
    require operational qualification. None is inferred from trace counts. -/
structure Qualified (n : Native K V) (d : Deployment K V) (id : Producer) : Prop where
  discipline : ∀ u v, d.owner u = id →
    Journal ((d.port id).log u v) ((d.port id).state u v)
  witnessed : ∀ u v, d.owner u = id → Reaches n u →
    (n.requiresChild u v ↔ Op.send ∈ (d.port id).log u v)
  immutable : ∀ k, d.owner k = id → Reaches n k → (d.port id).captured k = n.fact k

def Fenced (a : Deployment K V) : Prop :=
  ∀ u v, Closed ((a.port (a.owner u)).state u v)

theorem compose_sources (reserved : n.origin = d.reserved)
    (workflow : Qualified n d .workflow) (core : Qualified n d .core)
    (harness : Qualified n d .harness) (fence : Fenced d) :
    Enrolled n (censusOf d) := by
  have all : ∀ id, Qualified n d id := by
    intro id
    cases id
    · exact workflow
    · exact core
    · exact harness
  refine ⟨reserved, ?_, ?_⟩
  · intro u hu v
    have port := all (d.owner u)
    exact (port.witnessed u v rfl hu).trans (seal_matches_physical
      (port.discipline u v rfl) (fence u v))
  · intro k hk
    exact (all (d.owner k)).immutable k rfl hk

/-- Losing the confirmation after an irreversible action is consistent
    with an actual effect. That state must remain outside a final cut. -/
theorem lost_reply_is_not_absence :
    Journal [.reserve,.send,.lose,.observe] .uncertain ∧
    Op.send ∈ [.reserve,.send,.lose,.observe] ∧ ¬Closed .uncertain := by
  exact ⟨.observe (.lose (.send (.reserve .empty))),by simp,unresolved_prevents_seal (.inr (.inr rfl))⟩

end WTI
