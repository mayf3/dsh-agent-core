import Composition

namespace WTI

def lone : Native Bool Nat := ⟨false,fun _ _ => False,fun _ => 7⟩
def hidden : Native Bool Nat := ⟨false,fun u v => u = false ∧ v = true,fun _ => 7⟩
def oneRow : List (Bool × Nat) := [(false,7)]

theorem lone_checked : Checked lone oneRow (fun _ => 0) := by
  refine ⟨⟨7,by simp [oneRow,lone]⟩,?_,?_,?_,by simp [oneRow]⟩
  · exact fun _ e => e.elim
  · rintro k ⟨v,mem⟩
    exact .inl (Prod.mk.inj (List.mem_singleton.mp mem)).1
  · intro k v mem
    exact (Prod.mk.inj (List.mem_singleton.mp mem)).2

theorem register_self {K V : Type} (n : Native K V) : Enrolled n n :=
  ⟨rfl,fun _ _ => Iff.rfl,fun _ => rfl⟩

theorem blind_branch :
    Checked lone oneRow (fun _ => 0) ∧ Reaches hidden true ∧
    ¬Has oneRow true ∧ ¬Enrolled hidden lone := by
  have real : Reaches hidden true := .next .first ⟨rfl,rfl⟩
  have absent : ¬Has oneRow true := by simp [oneRow,Has]
  exact ⟨lone_checked,real,absent,fun enrolled =>
    missing_branch_rejected enrolled real absent lone_checked⟩

/-- Identical observed inputs, different native worlds. No post-processor
    using only the observed census and rows can classify both correctly. -/
theorem reader_alone_insufficient
    (verdict : Native Bool Nat → List (Bool × Nat) → Bool) :
    ¬(∀ real : Native Bool Nat, real.origin = lone.origin → real.fact = lone.fact →
      (verdict lone oneRow = true ↔ ∀ k, Reaches real k → Has oneRow k)) := by
  intro all
  have accept := (all lone rfl rfl).mpr
    (fun _ h => every_descendant (register_self lone) lone_checked h)
  exact blind_branch.2.2.1 ((all hidden rfl rfl).mp accept true blind_branch.2.1)

theorem equal_counts_wrong_key :
    let swapped := [(true,7)]
    swapped.length = oneRow.length ∧
    (swapped.map Prod.snd = oneRow.map Prod.snd) ∧
    ¬Checked lone swapped (fun _ => 0) := by
  refine ⟨rfl,rfl,?_⟩
  intro ok
  have root := ok.entry
  simp [Has,lone] at root

/-- A self-referential orphan passes a weaker check requiring any parent.
    Strictly decreasing rank is necessary on the witnessing tree. -/
def loopOrphan : Native Bool Nat := ⟨false,fun u v => u = true ∧ v = true,fun _ => 7⟩

theorem self_link_is_not_provenance :
    let rows := [(false,7),(true,7)]
    Has rows loopOrphan.origin ∧
    (∀ k, Has rows k → k = loopOrphan.origin ∨
      ∃ p, Has rows p ∧ loopOrphan.requiresChild p k) ∧
    (∀ rank, ¬Checked loopOrphan rows rank) := by
  intro rows
  have mem : ∀ k, Has rows k := by intro k; cases k <;> simp [Has,rows]
  refine ⟨mem _,?_,?_⟩
  · intro k _
    cases k with
    | false => exact .inl rfl
    | true => exact .inr ⟨true,mem _,rfl,rfl⟩
  · intro rank valid
    rcases valid.parent (mem true) with h | ⟨p,_,⟨e,_⟩,lt⟩
    · contradiction
    · rw [e] at lt; exact Nat.lt_irrefl _ lt

theorem effect_unknown_can_persist (n : Nat) :
    Journal ([.reserve,.send,.lose] ++ List.replicate n .observe) .uncertain ∧
    ¬Closed .uncertain := by
  refine ⟨?_,unresolved_prevents_seal (.inr (.inr rfl))⟩
  induction n with
  | zero => exact .lose (.send (.reserve .empty))
  | succ n ih =>
    rw [List.replicate_succ',← List.append_assoc]
    exact .observe ih

theorem expired_at_handoff {a : Authority} {s t : Gate} {msg : Request} {h : List Request}
    (path : Path a s h t) (expired : a.expiry msg.via ≤ s.clock) : msg ∉ h := by
  intro mem
  exact Nat.not_le_of_gt ((release_before_expiry path).2 msg mem) expired

theorem post_audit_expiry {K V : Type} {c : Cut K V}
    (expired : c.auth.expiry (.reader ⟨c.tag,.receipt⟩) ≤ c.finalGate.clock) : ¬Verified c := by
  intro ok
  exact Nat.not_le_of_gt ok.receipt.afterAudit.fresh expired

/-- Earlier clearance, a valid reader and an outstanding reservation are
    all insufficient if one source has expired or disconnected. -/
theorem outdated_source_blocks_release {a : Authority} {s t : Gate} {target : Target} {id}
    (p : Producer)
    (stale : a.expiry (.source p target.tag.scope) ≤ s.clock ∨
      ¬a.permits (.source p target.tag.scope) s.clock ∨
      ∀ key, (p,target,key) ∈ s.holds →
        a.lease p target key ≤ s.clock ∨ ¬a.connected p target key s.clock) :
    ¬Step a s (some ⟨.reader target,id⟩) t := by
  intro step
  cases step with
  | release _ _ _ _ _ holds =>
    obtain ⟨key,mem,active⟩ := holds p
    rcases stale with expired | refused | lost
    · exact Nat.not_le_of_gt active.snapshot expired
    · exact refused active.permitted
    · rcases lost key mem with timedOut | disconnected
      · exact Nat.not_le_of_gt active.held timedOut
      · exact disconnected active.attached

theorem source_expires_after_audit {K V : Type} {c : Cut K V} (p : Producer)
    (stale : c.auth.expiry (.source p c.tag.scope) ≤ c.finalGate.clock ∨
      ¬c.auth.permits (.source p c.tag.scope) c.finalGate.clock) : ¬Verified c := by
  intro ok
  have current := ok.receipt.current p
  exact stale.elim (Nat.not_le_of_gt current.1) (fun h => h current.2)

/-- Regression. Three holds obtained at 0. Time advances to 1. The reader's
    window lasts until 2, the sources' only until 1. -/
def splitDeadline : Authority where
  offline := fun _ _ _ => True
  permits := fun via t => match via with | .source _ _ => t < 1 | _ => True
  audited := fun _ => True
  expiry := fun via => match via with | .source _ _ => 1 | _ => 2
  lease := fun _ _ _ => 2
  connected := fun _ _ _ _ => True
  drained := fun _ => False
  qualifiedReopen := fun _ => False

theorem tick_regression (tag : Tag) (endState : Gate) :
    let v := Target.mk tag .receipt
    let out := Request.mk (.reader v) 7
    let g : Gate := { freshGate tag.scope.epoch with
      loaded := [(.core,tag.scope),(.workflow,tag.scope),(.harness,tag.scope)],
      holds := [(.workflow,v,4),(.core,v,5),(.harness,v,6)],
      spent := [6,5,4,3,2,1], pending := some out }
    (∀ p, ∃ k, (p,v,k) ∈ g.holds ∧ Effective splitDeadline p v k 0) ∧
    Step splitDeadline g none {g with clock := 1} ∧
    Clearance splitDeadline out 1 ∧
    ¬Step splitDeadline {g with clock := 1} (some out) endState := by
  intro v out g
  have before : ∀ p k, Effective splitDeadline p v k 0 := by
    intro p k
    constructor <;> simp [splitDeadline]
  refine ⟨?_,.tick _ _ (by simp [g,freshGate]),?_,?_⟩
  · intro p
    cases p with
    | workflow => exact ⟨4,by simp [g],before _ _⟩
    | core => exact ⟨5,by simp [g],before _ _⟩
    | harness => exact ⟨6,by simp [g],before _ _⟩
  · constructor <;> simp [out,splitDeadline]
  · exact outdated_source_blocks_release .workflow (.inl (Nat.le_refl 1))

theorem invalidates_split_approval {K V : Type} {c : Cut K V}
    (profile : c.auth = splitDeadline) (late : c.finalGate.clock = 1) : ¬Verified c := by
  exact source_expires_after_audit .core (.inl (by rw [profile,late]; exact Nat.le_refl _))

end WTI
