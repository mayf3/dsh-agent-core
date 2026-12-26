import Census

/- A topological schedule is a checkable witness. The reader uses a queue
   to find one. Here the checker validates ranks without reusing that search.
   Typed edge values and parallel ordinals are part of V. Only the incidence
   relation is projected to pairs, never the native fact table. -/
namespace WTI

variable {K V : Type} [DecidableEq K]

def scheduleOK (root : K) (keys : List K) (edges : List (K × K)) (rank : K → Nat) :=
  keys.contains root &&
  edges.all (fun p => keys.contains p.1 && keys.contains p.2 &&
    p.2 != root && decide (rank p.1 < rank p.2)) &&
  keys.all (fun v => v == root || edges.any (fun p => p.2 == v))

structure SourcesAgree (n : Native K V) (xs : List (K × V)) (edges : List (K × K)) : Prop where
  value : ∀ {k v}, (k,v) ∈ xs → v = n.fact k
  required : ∀ {u v}, Has xs u → (n.requiresChild u v ↔ (u,v) ∈ edges)

omit [DecidableEq K] in
theorem key_iff {k : K} {xs : List (K × V)} : k ∈ xs.map Prod.fst ↔ Has xs k := by
  rw [List.mem_map]
  constructor
  · rintro ⟨⟨a,b⟩,mem,eq⟩
    change a = k at eq
    subst a
    exact ⟨b,mem⟩
  · rintro ⟨v,mem⟩
    exact ⟨(k,v),mem,rfl⟩

variable [DecidableEq V] {n : Native K V} {xs ys : List (K × V)}
    {edges : List (K × K)} {rank : K → Nat}

theorem schedule_and_inventory (localEvidence : SourcesAgree n xs edges)
    (schedule : scheduleOK n.origin (xs.map Prod.fst) edges rank = true)
    (inventory : censusOK xs ys = true) : Checked n ys rank := by
  simp only [scheduleOK,Bool.and_eq_true,List.contains_iff,List.all_eq_true,decide_eq_true_eq,
    Bool.or_eq_true,List.any_eq_true,beq_iff_eq] at schedule
  obtain ⟨⟨start,order⟩,parents⟩ := schedule
  apply transfer_checks _ inventory
  refine ⟨key_iff.mp start,?_,?_,localEvidence.value,(census_reflects_equality.mp inventory).1⟩
  · intro u v has edge
    have member := (localEvidence.required has).mp edge
    exact key_iff.mp (order _ member).1.1.2
  · intro v has
    rcases parents _ (key_iff.mpr has) with root | ⟨⟨u,w⟩,edge,eq⟩
    · exact .inl root
    · change w = v at eq
      subst w
      have ready : Has xs u := key_iff.mp (order _ edge).1.1.1
      exact .inr ⟨u,ready,(localEvidence.required ready).mpr edge,(order _ edge).2⟩

theorem executable_to_cut (c : Cut K V)
    (resolve : c.resolve c.tag.scope.tenant c.tag.scope.root = c.native.origin)
    (birth : c.native.origin = c.services.reserved)
    (svc : Qualified c.native c.services .workflow)
    (core : Qualified c.native c.services .core)
    (harness : Qualified c.native c.services .harness)
    (fenced : Fenced c.services)
    (sources : SourcesAgree (censusOf c.services) xs edges)
    (schedule : scheduleOK c.services.reserved (xs.map Prod.fst) edges c.rank = true)
    (matched : censusOK xs c.wire.flatten = true)
    (receiver : Delivered c.auth c.tag (K × V) c.wire c.arrived c.events c.history
      c.receiptId c.finalGate) : Verified c :=
  ⟨resolve,birth,svc,core,harness,fenced,schedule_and_inventory sources schedule matched,receiver⟩

/-- The entire small graph language on three labelled keys, self-edges
    included. The sole allowed root is zero. Either order of the remaining
    vertices is tried, without using the production queue. -/
def onThree (mask : Nat) : Bool :=
  let keys := [0,1,2]
  let edges := keys.flatMap (fun p =>
    (keys.filter (fun q => mask.testBit (p * 3 + q))).map (fun q => (p,q)))
  scheduleOK 0 keys edges id ||
    scheduleOK 0 keys edges (fun k => if k = 0 then 0 else 3-k)

def smallCensuses : List (List (Nat × Nat)) :=
  let atoms := [(0,0),(0,1),(1,0),(1,1)]
  (List.range 4).flatMap (fun n =>
    Nat.rec [[]] (fun _ prior => atoms.flatMap (fun p => prior.map (p :: ·))) n)

theorem graph_controls : onThree 0 = false ∧ onThree 6 = true ∧ onThree 34 = true ∧
    onThree 162 = false ∧ onThree 258 = false := by decide

theorem census_controls :
    censusOK [(0,1),(1,0)] [(1,0),(0,1)] = true ∧
    censusOK [(0,1),(1,0)] [(1,0),(1,0)] = false ∧
    censusOK [(0,1),(1,0)] [(1,1),(0,0)] = false := by decide

end WTI
