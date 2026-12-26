import Composition

/- Executable extensional counterpart of compareSet from census.js. The
   two directions intentionally differ. Each original key must resolve to
   its original value. Each received key must exist in the native inventory.
   Duplicate keys are errors, including identical duplicates. -/
namespace WTI

variable {K V : Type} [DecidableEq K] [DecidableEq V]

def censusOK (native got : List (K × V)) : Bool :=
  decide (native.map Prod.fst).Nodup && decide (got.map Prod.fst).Nodup &&
  native.all (fun x => got.lookup x.1 == some x.2) &&
  got.all (fun x => (native.lookup x.1).isSome)

variable {xs ys : List (K × V)} {k : K} {v : V}

omit [DecidableEq V] in
theorem unique_lookup (nd : (xs.map Prod.fst).Nodup) :
    xs.lookup k = some v ↔ (k,v) ∈ xs := by
  rw [List.lookup_eq_some_iff]
  constructor
  · rintro ⟨a,b,eq,_⟩
    exact List.mem_iff_append.mpr ⟨a,b,eq⟩
  · intro mem
    obtain ⟨a,b,eq⟩ := List.mem_iff_append.mp mem
    rw [eq,List.map_append,List.map_cons] at nd
    refine ⟨a,b,eq,?_⟩
    intro x hx
    have disjoint := (List.pairwise_append.mp nd).2.2
    have diff : x.fst ≠ k := disjoint _ (List.mem_map_of_mem hx) _ (by simp)
    simpa using Ne.symm diff

theorem census_reflects_equality :
    censusOK xs ys = true ↔
      (xs.map Prod.fst).Nodup ∧ (ys.map Prod.fst).Nodup ∧
      ∀ x : K × V, x ∈ xs ↔ x ∈ ys := by
  simp only [censusOK,Bool.and_eq_true,decide_eq_true_eq,List.all_eq_true,beq_iff_eq]
  constructor
  · rintro ⟨⟨⟨nx,ny⟩,each⟩,back⟩
    refine ⟨nx,ny,?_⟩
    rintro ⟨k,v⟩
    constructor
    · intro mem
      exact (unique_lookup ny).mp (each _ mem)
    · intro mem
      have present : (xs.lookup k).isSome := back _ mem
      cases found : xs.lookup k with
      | none => simp [found] at present
      | some w =>
        have native := (unique_lookup nx).mp found
        have eq : some w = some v := (each _ native).symm.trans ((unique_lookup ny).mpr mem)
        rw [← Option.some.inj eq]
        exact native
  · rintro ⟨nx,ny,eq⟩
    refine ⟨⟨⟨nx,ny⟩,fun x m => (unique_lookup ny).mpr ((eq x).mp m)⟩,?_⟩
    intro x m
    have lookup : xs.lookup x.1 = some x.2 := (unique_lookup nx).mpr ((eq x).mpr m)
    simp [lookup]

theorem transfer_checks {n : Native K V} {rank}
    (source : Checked n xs rank) (matched : censusOK xs ys = true) : Checked n ys rank := by
  obtain ⟨_,ny,eq⟩ := census_reflects_equality.mp matched
  have keep (k : K) : Has xs k ↔ Has ys k := by
    exact exists_congr fun v => eq (k,v)
  refine ⟨(keep _).mp source.entry,?_,?_,fun pair => source.exactValue ((eq _).mpr pair),ny⟩
  · intro u v prior edge
    exact (keep _).mp (source.expand ((keep _).mpr prior) edge)
  · intro v mem
    rcases source.parent ((keep _).mpr mem) with origin | ⟨u,h,edge,lt⟩
    · exact .inl origin
    · exact .inr ⟨u,(keep _).mp h,edge,lt⟩

theorem final_census (c : Cut K V) (ok : Verified c) :
    censusOK c.wire.flatten (result c) = true := by
  apply census_reflects_equality.mpr
  exact ⟨ok.proof.uniqueKey,(assembled ok).2.uniqueKey,
    fun _ => by rw [result,eof_exact ok.receipt.received ok.receipt.eof]⟩

theorem substitute_equal_count_rejected (x y : K × V) (diff : x ≠ y) :
    censusOK [x] [y] = false := by
  cases h : censusOK [x] [y] with
  | false => rfl
  | true =>
    have eq := (census_reflects_equality.mp h).2.2 x
    exact False.elim (diff (List.mem_singleton.mp (eq.mp (by simp))))

end WTI
