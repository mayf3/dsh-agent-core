import Std

/- The independent native census is not defined by the packet. A node key is a
   physical occurrence including its root, producer partition and epoch. Edges
   include required history and disclosure dependencies, not just business flow.
   A value includes the exact input, output and all typed parent edges. -/
namespace WTI

structure Native (K V : Type) where
  origin : K
  requiresChild : K → K → Prop
  fact : K → V

variable {K V : Type}

inductive Reaches (n : Native K V) : K → Prop where
  | first : Reaches n n.origin
  | next {u v} : Reaches n u → n.requiresChild u v → Reaches n v

/-- Local producer assumptions. No assumption says which keys the packet contains.
    Off-path facts, other tenants and unrelated jobs need not agree. -/
structure Enrolled (actual census : Native K V) : Prop where
  reservedOrigin : actual.origin = census.origin
  atStep : ∀ {u}, Reaches actual u → ∀ v,
    actual.requiresChild u v ↔ census.requiresChild u v
  atSource : ∀ {u}, Reaches actual u → census.fact u = actual.fact u

def Has (rows : List (K × V)) (k : K) : Prop := ∃ v, (k,v) ∈ rows

/-- rank witnesses a rooted spanning tree, not timestamp order. Every extra
    edge is retained in the native fact. Joins and cycles need no limitation. -/
structure Checked (census : Native K V) (rows : List (K × V)) (rank : K → Nat) : Prop where
  entry : Has rows census.origin
  expand : ∀ {u v}, Has rows u → census.requiresChild u v → Has rows v
  parent : ∀ {v}, Has rows v → v = census.origin ∨
    ∃ u, Has rows u ∧ census.requiresChild u v ∧ rank u < rank v
  exactValue : ∀ {k v}, (k,v) ∈ rows → v = census.fact k
  uniqueKey : (rows.map Prod.fst).Nodup

variable {actual census : Native K V} {rows : List (K × V)} {rank : K → Nat}

theorem every_descendant (reg : Enrolled actual census) (ok : Checked census rows rank)
    {k} (p : Reaches actual k) : Has rows k := by
  induction p with
  | first => rw [reg.reservedOrigin]; exact ok.entry
  | next prior edge ih => exact ok.expand ih ((reg.atStep prior _).mp edge)

theorem no_orphan (reg : Enrolled actual census) (ok : Checked census rows rank)
    {k} (mem : Has rows k) : Reaches actual k := by
  suffices ∀ b v, rank v < b → Has rows v → Reaches actual v from
    this (rank k + 1) k (Nat.lt_succ_self _) mem
  intro b
  induction b with
  | zero => intro v h; omega
  | succ b ih =>
    intro v bound present
    rcases ok.parent present with rfl | ⟨u, prev, edge, smaller⟩
    · rw [← reg.reservedOrigin]; exact .first
    · have hp := ih u (by omega) prev
      exact .next hp ((reg.atStep hp _).mpr edge)

/-- Exact membership, including all bytes, even for a hidden intermediate
    retry with no distinct business result. The reverse direction excludes
    extra rows and cross-instance substitutions. -/
theorem local_checks_iff_native (reg : Enrolled actual census) (ok : Checked census rows rank)
    (k : K) (v : V) :
    (k,v) ∈ rows ↔ Reaches actual k ∧ v = actual.fact k := by
  constructor
  · intro mem
    have reach := no_orphan reg ok (k := k) ⟨v,mem⟩
    exact ⟨reach,(ok.exactValue mem).trans (reg.atSource reach)⟩
  · rintro ⟨reach,rfl⟩
    obtain ⟨w,hw⟩ := every_descendant reg ok reach
    rwa [← reg.atSource reach, ← ok.exactValue hw]

theorem count_from_keys [BEq (K × V)] [LawfulBEq (K × V)] (ok : Checked census rows rank) (x : K × V) :
    rows.count x ≤ 1 := by
  have nd : rows.Nodup := List.Pairwise.of_map Prod.fst
    (fun _ _ h eq => h (congrArg Prod.fst eq)) ok.uniqueKey
  clear ok
  induction rows with
  | nil => simp
  | cons y ys ih =>
    obtain ⟨outside,tail⟩ := List.nodup_cons.mp nd
    by_cases e : y = x
    · subst y
      simp [List.count_cons,List.count_eq_zero.mpr outside]
    · simpa [List.count_cons,e] using ih tail

theorem two_verified_reads (reg : Enrolled actual census) (a : Checked census rows rank)
    {ys : List (K × V)} {otherRank} (b : Checked census ys otherRank) :
    rows.Perm ys := by
  classical
  letI : BEq (K × V) := instBEqOfDecidableEq
  apply List.perm_iff_count.mpr
  rintro ⟨k,v⟩
  have le₁ := count_from_keys a (k,v)
  have le₂ := count_from_keys b (k,v)
  have eq := (local_checks_iff_native reg a k v).trans (local_checks_iff_native reg b k v).symm
  rw [← List.count_pos_iff, ← List.count_pos_iff] at eq
  omega

theorem missing_branch_rejected (reg : Enrolled actual census)
    {k} (real : Reaches actual k) (missing : ¬Has rows k) :
    ¬ Checked census rows rank := by
  intro ok
  exact missing (every_descendant reg ok real)

theorem wrong_bytes_rejected (reg : Enrolled actual census)
    {k v} (claimed : (k,v) ∈ rows) (wrong : v ≠ actual.fact k) :
    ¬ Checked census rows rank := by
  intro ok
  exact wrong ((local_checks_iff_native reg ok k v).mp claimed).2

theorem different_occurrences_preserved (reg : Enrolled actual census)
    (ok : Checked census rows rank) {a b : K}
    (pa : Reaches actual a) (pb : Reaches actual b) (different : a ≠ b) :
    (a,actual.fact a) ∈ rows ∧ (b,actual.fact b) ∈ rows ∧
    (a,actual.fact a) ≠ (b,actual.fact b) := by
  exact ⟨(local_checks_iff_native reg ok _ _).mpr ⟨pa,rfl⟩,
    (local_checks_iff_native reg ok _ _).mpr ⟨pb,rfl⟩, fun h => different (congrArg Prod.fst h)⟩

end WTI
