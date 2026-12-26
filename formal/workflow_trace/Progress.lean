import Limits

/- Non-vacuity and conditional progress. This constructs one finite schedule
   if the issuer, auditors, producers and receiver remain serviceable. No
   implication of eventual success under loss or revocation is intended. -/
namespace WTI

def Available (a : Authority) (s : Scope) :=
  (∀ v id, who v = s → Clearance a ⟨v,id⟩ 0) ∧
  ∀ p (t : Target) id, t.tag.scope = s → Effective a p t id 0

structure Idle (g : Gate) (s : Scope) (n : Nat) : Prop where
  fixed : s.epoch = g.epoch
  active : g.mode = .active
  idle : g.pending = none
  instant : g.clock = 0
  loaded : ∀ p, (p,s) ∈ g.loaded
  unused : ∀ id, n ≤ id → id ∉ g.spent

def three (v : Target) (n : Nat) : List Request :=
  [⟨.hold .workflow v,n⟩,⟨.hold .core v,n+1⟩,⟨.hold .harness v,n+2⟩]

variable {a : Authority} {g : Gate} {h : List Request} {tag : Tag}
    {n : Nat} {part : Transfer}

theorem fetch_all {k : Scope} (ready : Available a k) :
    ∃ g log, Path a (freshGate k.epoch) log g ∧ Idle g k 3 := by
  have first := Path.more (Path.stay (a := a) (freshGate k.epoch))
    (Step.fetch .workflow k 0 rfl ⟨rfl,rfl,by simp [freshGate]⟩ (ready.1 _ _ rfl))
  have second := Path.more first
    (Step.fetch .core k 1 rfl ⟨rfl,rfl,by simp [freshGate]⟩ (ready.1 _ _ rfl))
  have third := Path.more second
    (Step.fetch .harness k 2 rfl ⟨rfl,rfl,by simp [freshGate]⟩ (ready.1 _ _ rfl))
  refine ⟨_,_,third,rfl,rfl,rfl,rfl,?_,?_⟩
  · intro p; cases p <;> simp
  · intro id bound; simp [freshGate]; omega

theorem one_release_possible (ready : Available a tag.scope)
    (soFar : Path a (freshGate tag.scope.epoch) h g) (idle : Idle g tag.scope n)
    (part : Transfer) :
    ∃ t, Path a (freshGate tag.scope.epoch)
      (h ++ three ⟨tag,part⟩ n ++ [⟨.reader ⟨tag,part⟩,n+3⟩]) t ∧ Idle t tag.scope (n+4) := by
  have allowed : ∀ v id, who v = tag.scope → Clearance a ⟨v,id⟩ g.clock := by
    rw [idle.instant]; exact ready.1
  let v := Target.mk tag part
  have p := Path.more soFar (Step.source .workflow v n idle.idle
    ⟨idle.active,idle.fixed,idle.unused n (Nat.le_refl n)⟩ (allowed _ _ rfl) (idle.loaded _))
  have q := Path.more p (Step.source .core v (n+1) idle.idle
    ⟨idle.active,idle.fixed,by simp [idle.unused (n+1) (by omega)]⟩ (allowed _ _ rfl) (idle.loaded _))
  have z := Path.more q (Step.source .harness v (n+2) idle.idle
    ⟨idle.active,idle.fixed,by simp [idle.unused (n+2) (by omega)]⟩ (allowed _ _ rfl) (idle.loaded _))
  have arm := Path.more z (Step.reserve v (n+3) idle.idle
    ⟨idle.active,idle.fixed,by simp [idle.unused (n+3) (by omega)]⟩ (allowed _ _ rfl))
  have send := Path.more arm (Step.release v (n+3) rfl
    ⟨idle.active,idle.fixed,by simp [idle.unused (n+3) (by omega)]⟩
    (allowed _ _ rfl) (by
      intro agent
      have witnesses : ∀ id, Effective a agent v id g.clock := by
        intro id; rw [idle.instant]; exact ready.2 _ _ _ rfl
      cases agent with
      | workflow => exact ⟨n,by simp,witnesses _⟩
      | core => exact ⟨n+1,by simp,witnesses _⟩
      | harness => exact ⟨n+2,by simp,witnesses _⟩))
  simp only [Option.toList_none,Option.toList_some,List.append_nil,List.append_assoc,
             List.cons_append,List.nil_append] at send
  rw [List.append_assoc]
  refine ⟨_,send,idle.fixed,idle.active,rfl,idle.instant,idle.loaded,?_⟩
  intro id floor
  simp [afterSend,idle.unused id (by omega)]
  omega

theorem possible_pages {A : Type} (ready : Available a tag.scope) (wire : List (List A))
    (idx : Nat) (bound : idx ≤ wire.length) :
    ∃ g log frames, Path a (freshGate tag.scope.epoch) log g ∧ Idle g tag.scope (idx * 4 + 3) ∧
      Pages tag wire frames (wire.take idx) ∧ (frames.map pageRequest).Sublist log := by
  induction idx with
  | zero =>
    obtain ⟨g,log,step,idle⟩ := fetch_all ready
    refine ⟨g,log,[],step,idle,?_,by simp⟩
    simp only [List.take_zero]; exact .start
  | succ i ih =>
    have lt : i < wire.length := bound
    obtain ⟨g,log,frames,path,available,ps,links⟩ := ih (by omega)
    obtain ⟨t,moved,left⟩ := one_release_possible ready path available (.page i)
    let f : Frame Tag A := ⟨tag,i,wire[i],i*4+3+3⟩
    rw [List.take_succ_eq_append_getElem lt,show (i+1)*4+3 = i*4+3+4 by omega]
    refine ⟨t,_,frames ++ [f],moved,left,.advance f ps rfl ?_ ?_,?_⟩
    · simp [f,Nat.min_eq_left (Nat.le_of_lt lt)]
    · exact List.getElem?_eq_some_iff.mpr ⟨lt,rfl⟩
    · rw [List.map_append]
      exact (links.trans (List.sublist_append_left _ _)).append_right [pageRequest f]

theorem finite_delivery_possible {A : Type} (ready : Available a tag.scope)
    (wire : List (List A)) :
    ∃ frames log id t, Delivered a tag A wire wire frames log id t := by
  obtain ⟨g,log,frames,path,idle,ps,links⟩ := possible_pages ready wire wire.length (by omega)
  rw [List.take_length] at ps
  obtain ⟨t,moved,done⟩ := one_release_possible ready path idle .receipt
  refine ⟨frames,_,_,t,moved,ps,links.trans (List.sublist_append_left _ _),
    by simp,done.active,done.fixed.symm,?_,?_⟩
  · rw [done.instant]; exact ready.1 _ _ rfl
  · intro p
    rw [done.instant]
    have valid := ready.1 (.source p tag.scope) 0 rfl
    exact ⟨valid.fresh,valid.current⟩

def openExample : Authority :=
  ⟨fun _ _ _ => True,fun _ _ => True,fun _ => True,fun _ => 1,
    fun _ _ _ => 1,fun _ _ _ _ => True,fun _ => False,fun _ => False⟩

def idleService : Deployment Bool Nat :=
  ⟨fun _ => .workflow,fun _ => ⟨fun _ _ => [],fun _ _ => .empty,fun _ => 7⟩,false⟩

theorem sample_qualified (p : Producer) : Qualified lone idleService p := by
  refine ⟨fun _ _ _ => .empty,?_,fun _ _ _ => rfl⟩
  simp [idleService,lone]

/-- An actual inhabitant of the antecedent. A protected root with no
    descendants is sufficient. The gate still requires all three sources. -/
theorem verified_example (tag : Tag) :
    ∃ c : Cut Bool Nat, Verified c ∧ result c = oneRow := by
  have available : Available openExample tag.scope :=
    ⟨fun _ _ _ => ⟨trivial,trivial,trivial,by simp [openExample]⟩,
     fun _ _ _ _ => ⟨by simp [openExample],trivial,by simp [openExample],trivial,by simp [openExample],trivial⟩⟩
  obtain ⟨frames,log,id,t,signed⟩ := finite_delivery_possible available [oneRow]
  let c : Cut Bool Nat := ⟨fun _ _ => false,lone,idleService,openExample,tag,fun _ => 0,
    [oneRow],[oneRow],frames,log,id,t⟩
  refine ⟨c,⟨rfl,rfl,sample_qualified _,sample_qualified _,sample_qualified _,?_,?_,signed⟩,rfl⟩
  · exact fun _ _ => .inl rfl
  · refine ⟨lone_checked.entry,?_,?_,lone_checked.exactValue,lone_checked.uniqueKey⟩
    · intro u v _ invalid
      contradiction
    · rintro k ⟨w,mem⟩
      exact .inl (Prod.mk.inj (List.mem_singleton.mp mem)).1

end WTI
