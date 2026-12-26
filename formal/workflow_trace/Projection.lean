import Intervals

/- A reader that iterates maps uses a stable filter, not a sorted lookup.
   Its storage order may interleave sources arbitrarily. Model the order of
   the verified rows in memory separately from their arrival over the wire. -/
namespace WTI

variable {K V : Type} {c : Cut K V} {s : Interval K}

/-- A classifier and position decoder are appropriate for this scope if
    they are inverses to the native directory on relevant keys. This is
    independent of the reader and says nothing about its output. -/
structure Directory (n : Native K V) (s : Interval K) (pick : K → Bool) (pos : K → Nat) : Prop where
  sound : ∀ k, Reaches n k → pick k → pos k < s.bound ∧ k = s.slot (pos k)
  recognize : ∀ i, i < s.bound → pick (s.slot i) ∧ pos (s.slot i) = i

def selectRows (table : List (K × V)) (pick : K → Bool) := table.filter fun x => pick x.1

def orderOf (table : List (K × V)) (pick : K → Bool) (pos : K → Nat) :=
  (selectRows table pick).map (fun x => pos x.1)

theorem same_strict_sequence {xs ys : List Nat}
    (left : xs.Pairwise (· < ·)) (right : ys.Pairwise (· < ·))
    (both : ∀ n, n ∈ xs ↔ n ∈ ys) : xs = ys := by
  induction xs generalizing ys with
  | nil => cases ys with
    | nil => rfl
    | cons y ys => simpa using both y
  | cons x xs ih => cases ys with
    | nil => simpa using both x
    | cons y ys =>
      obtain ⟨later,l⟩ := List.pairwise_cons.mp left
      obtain ⟨after,r⟩ := List.pairwise_cons.mp right
      have h : x = y := by
        rcases List.mem_cons.mp ((both x).mp (by simp)) with eq | mem
        · exact eq
        · rcases List.mem_cons.mp ((both y).mpr (by simp)) with eq | back
          · exact eq.symm
          · exact False.elim (Nat.lt_asymm (later y back) (after x mem))
      subst y
      apply congrArg (List.cons x)
      apply ih l r
      intro n
      constructor
      · intro m
        exact (List.mem_cons.mp ((both n).mp (.tail _ m))).resolve_left (Nat.ne_of_gt (later n m))
      · intro m
        exact (List.mem_cons.mp ((both n).mpr (.tail _ m))).resolve_left (Nat.ne_of_gt (after n m))

variable {pick : K → Bool} {pos : K → Nat} {table : List (K × V)}

theorem enumerated_ordinals (ok : Verified c) (sealed : Sealed c.native s)
    (directory : Directory c.native s pick pos) (index : table.Perm (result c))
    (forward : (orderOf table pick pos).Pairwise (· < ·)) :
    orderOf table pick pos = List.range s.bound := by
  apply same_strict_sequence forward List.pairwise_lt_range
  have exactRows := (four_service_exactness ok).2.2.1
  intro i
  rw [List.mem_range]
  constructor
  · intro m
    obtain ⟨⟨k,v⟩,present,rfl⟩ := List.mem_map.mp m
    obtain ⟨member,chosen⟩ := List.mem_filter.mp present
    exact (directory.sound k ((exactRows k v).mp (index.mem_iff.mp member)).1 chosen).1
  · intro lt
    have selected := directory.recognize i lt
    have found := (exactRows (s.slot i) _).mpr ⟨interval_reachable sealed lt,rfl⟩
    exact List.mem_map.mpr ⟨_,List.mem_filter.mpr ⟨index.mem_iff.mpr found,selected.1⟩,selected.2⟩

/-- No sorting, global time axis, expected count from the receiver or
    assumption about the contents of any returned row. -/
theorem iterator_exact (ok : Verified c) (sealed : Sealed c.native s)
    (directory : Directory c.native s pick pos) (index : table.Perm (result c))
    (forward : (orderOf table pick pos).Pairwise (· < ·)) :
    selectRows table pick =
      (List.range s.bound).map (fun i => (s.slot i,c.native.fact (s.slot i))) := by
  rw [← enumerated_ordinals ok sealed directory index forward,orderOf,List.map_map]
  have exactRows := (four_service_exactness ok).2.2.1
  symm
  refine Eq.trans (List.map_congr_left (g := id) ?_) ?_
  · rintro ⟨k,v⟩ mem
    obtain ⟨member,chosen⟩ := List.mem_filter.mp mem
    obtain ⟨reach,value⟩ := (exactRows k v).mp (index.mem_iff.mp member)
    change (s.slot (pos k),c.native.fact (s.slot (pos k))) = (k,v)
    rw [← (directory.sound k reach chosen).2,value]
  · exact List.map_id _

/-- With verified membership and an independent directory, local order
    is both sufficient and necessary for exact iteration by this reader. -/
theorem exact_iff_native_order (ok : Verified c) (sealed : Sealed c.native s)
    (directory : Directory c.native s pick pos) (index : table.Perm (result c)) :
    selectRows table pick =
      (List.range s.bound).map (fun i => (s.slot i,c.native.fact (s.slot i))) ↔
    (orderOf table pick pos).Pairwise (· < ·) := by
  refine ⟨fun exactView => ?_,iterator_exact ok sealed directory index⟩
  rw [orderOf,exactView,List.map_map]
  have unchanged : (List.range s.bound).map (fun i => pos (s.slot i)) =
      (List.range s.bound).map id :=
    List.map_congr_left (fun i m => (directory.recognize i (List.mem_range.mp m)).2)
  change ((List.range s.bound).map (fun i => pos (s.slot i))).Pairwise (· < ·)
  rw [unchanged,List.map_id]
  exact List.pairwise_lt_range

theorem iterator_bytes (ok : Verified c) (sealed : Sealed c.native s)
    (directory : Directory c.native s pick pos) (index : table.Perm (result c))
    (forward : (orderOf table pick pos).Pairwise (· < ·)) (bytes : V → List UInt8) :
    (selectRows table pick).flatMap (fun x => bytes x.2) =
    (List.range s.bound).flatMap (fun i => bytes (c.native.fact (s.slot i))) := by
  rw [iterator_exact ok sealed directory index forward,List.flatMap_map]

/-- Changing the interleaving with a sibling while preserving native
    order and the independently verified inventory changes no selected row. -/
theorem sibling_independent (ok : Verified c) (sealed : Sealed c.native s)
    (directory : Directory c.native s pick pos) (index : table.Perm (result c))
    (forward : (orderOf table pick pos).Pairwise (· < ·))
    {next : List (K × V)} (moved : next.Perm table)
    (stable : (orderOf next pick pos).Pairwise (· < ·)) :
    selectRows next pick = selectRows table pick := by
  rw [iterator_exact ok sealed directory (moved.trans index) stable,
      iterator_exact ok sealed directory index forward]

/-- A physical attempt, direction, invocation and stage form part of a
    field key. An unrelated event with an equal payload cannot fill it. -/
theorem single_field_exact [DecidableEq K] (ok : Verified c) (index : table.Perm (result c))
    {k : K} (real : Reaches c.native k) :
    selectRows table (fun key => key == k) = [(k,c.native.fact k)] := by
  have present := index.mem_iff.mpr (((four_service_exactness ok).2.2.1 k _).mpr ⟨real,rfl⟩)
  obtain ⟨left,right,eq⟩ := List.mem_iff_append.mp present
  have unique := (index.map Prod.fst).nodup_iff.mpr (four_service_exactness ok).2.1
  rw [eq,List.map_append,List.map_cons] at unique
  obtain ⟨_,tail,apart⟩ := List.pairwise_append.mp unique
  refine List.filter_eq_cons_iff.mpr ⟨left,right,eq,?_,by simp,List.filter_eq_nil_iff.mpr ?_⟩
  · intro x mem matched
    exact apart _ (List.mem_map_of_mem mem) k (by simp) (eq_of_beq matched)
  · intro x mem matched
    have member : x.1 ∈ right.map Prod.fst := List.mem_map_of_mem mem
    exact (List.nodup_cons.mp tail).1 (eq_of_beq matched ▸ member)

theorem fields_in_requested_order [DecidableEq K] (ok : Verified c)
    (index : table.Perm (result c)) (keys : List K)
    (real : ∀ k ∈ keys, Reaches c.native k) :
    keys.flatMap (fun k => (selectRows table (fun key => key == k)).map Prod.snd) =
    keys.map c.native.fact := by
  induction keys with
  | nil => rfl
  | cons k ks ih =>
    rw [List.flatMap_cons,single_field_exact ok index (real k (by simp)),
        ih (fun a h => real a (.tail _ h))]
    rfl

/-- With two distinct streams named main, one order inversion is enough.
    Every key and each value still occur exactly the same number of times. -/
theorem order_matters :
    [(0,1),(1,2),(2,3)].Perm [(2,3),(1,2),(0,1)] ∧
    selectRows [(0,1),(1,2),(2,3)] (fun k => k != 1) ≠
    selectRows [(2,3),(1,2),(0,1)] (fun k => k != 1) := by
  exact ⟨List.reverse_perm _ |>.symm,by decide⟩

/- Executable checks of the iterator after validation. Labels stand for
   distinguishable opaque byte strings, not hashes. A permutation can be
   observed in full, even if it fails to preserve a particular order. -/
def labPermutations (width : Nat) : List (List Nat) :=
  (List.range width).foldl (fun tails n =>
    (List.range (n+1)).flatMap (fun first =>
      tails.map (fun rest => first :: rest.map (fun i => if i < first then i else i+1)))) [[]]

def splitSessions (xs : List Nat) : List Nat :=
  let table := xs.map (fun i => (i,i))
  [0,1].flatMap (fun owner => (selectRows table (fun k => k / 3 == owner)).map Prod.snd)

/-- Keys represent named fields in display order. In the tool case there
    are five stages. In the retry case there are two physical pairs, ordered
    by attempt then direction. The iterator need not store them in this order. -/
def readFields (xs : List Nat) : List Nat :=
  let table := (List.range xs.length).zip xs
  (List.range xs.length).flatMap (fun i =>
    (selectRows table (fun k => k == i)).map Prod.snd)

theorem swapped_values_visible :
    readFields [0,1,2,3,4] ≠ readFields [0,2,1,3,4] ∧
    readFields [0,1,2,3] ≠ readFields [0,3,2,1] := by decide

theorem independent_native_orders :
    splitSessions [0,3,4,1,2,5] = [0,1,2,3,4,5] ∧
    splitSessions [1,3,4,0,2,5] ≠ [0,1,2,3,4,5] := by decide

def emittedLabels (width : Nat) (project : List Nat → List Nat) : String :=
  String.join (((labPermutations width).flatMap project).map toString)

end WTI
