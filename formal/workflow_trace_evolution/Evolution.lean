import Std

/- One native ordered partition. Row.key injectively encodes the typed slot
including its partition, root and generation. No hashing assumption in Lean. -/
namespace TraceEvolution
abbrev Row := Nat × Nat
abbrev Tape := List Row

def walk : Tape → Tape → Bool
  | [], [] => true
  | a :: as, b :: bs => decide (a = b) && walk as bs
  | _, _ => false

theorem walk_iff (xs ys : Tape) : walk xs ys = true ↔ xs = ys := by
  induction xs generalizing ys with
  | nil => cases ys <;> simp [walk]
  | cons x xs ih => cases ys <;> simp [walk, ih]

structure Premises where
  registered : Bool
  closed : Bool
  bound : Bool
  permitted : Bool
  receipt : Bool

def ready (p : Premises) : Bool :=
  p.registered && p.closed && p.bound && p.permitted && p.receipt

def accepts (p : Premises) (xs ys : Tape) : Bool :=
  ready p && decide (xs.map Prod.fst).Nodup && walk xs ys

theorem exact_cut (p : Premises) (xs ys : Tape) :
    accepts p xs ys = true ↔
    ((p.registered = true ∧ p.closed = true ∧ p.bound = true ∧
      p.permitted = true ∧ p.receipt = true) ∧
     (xs.map Prod.fst).Nodup ∧ xs = ys) := by
  simp only [accepts, ready, Bool.and_eq_true, decide_eq_true_eq, walk_iff, and_assoc]

theorem unique_delivery {p : Premises} {xs ys : Tape}
    (ok : accepts p xs ys = true) : (ys.map Prod.fst).Nodup := by
  obtain ⟨_, fresh, rfl⟩ := (exact_cut _ _ _).mp ok
  exact fresh

theorem release_revoked (p : Premises) (xs ys : Tape) :
    accepts {p with permitted := false} xs ys = false := by
  simp [accepts, ready]

theorem stale_after_insert (p : Premises) (left right : Tape) (item : Row) :
    accepts p (left ++ item :: right) (left ++ right) = false := by
  apply Bool.eq_false_iff.mpr
  intro h
  have hlen := congrArg List.length ((exact_cut _ _ _).mp h).2.2
  simp at hlen

theorem changed_value (p : Premises) (left right : Tape) (k a b : Nat) (ne : a ≠ b) :
    accepts p (left ++ (k,a) :: right) (left ++ (k,b) :: right) = false := by
  apply Bool.eq_false_iff.mpr
  intro h
  have bad := ((exact_cut _ _ _).mp h).2.2
  simp [ne] at bad

theorem same_prefix (left xs ys : Tape) :
    walk (left ++ xs) (left ++ ys) = walk xs ys := by
  induction left with
  | nil => rfl
  | cons x rest ih => simp [walk, ih]

-- A change in any one required partition invalidates the composed verdict.
-- The domain is supplied independently of the observed partitions.
def complete {S : Type} (p : S → Premises) (src got : S → Tape) :=
  ∀ s, accepts (p s) (src s) (got s) = true

theorem every_partition {S : Type} {p : S → Premises} {src got : S → Tape}
    (h : complete p src got) : src = got := by
  funext s
  exact ((exact_cut _ _ _).mp (h s)).2.2

theorem stale_reader {S : Type} {src old : S → Tape} (p : S → Premises)
    (s : S) (change : src s ≠ old s) : ¬complete p src old :=
  fun h => change (congrFun (every_partition h) s)

theorem repartition {p : Premises} {xs ys : Tape} (f : Row → Bool)
    (ok : accepts p xs ys = true) : xs.filter f = ys.filter f :=
  congrArg (List.filter f) ((exact_cut _ _ _).mp ok).2.2

def green : Premises := ⟨true,true,true,true,true⟩

-- Distinct visit keys, one session. Deduplicating by session drops an obligation.
theorem repeated_session :
    accepts green [(1,9),(2,9)] [(1,9),(2,9)] = true ∧
    accepts green [(1,9),(2,9)] [(1,9)] = false ∧
    accepts green [(1,9),(1,9)] [(1,9),(1,9)] = false := by decide

-- No equality checker sees a joint omission without an independent premise.
theorem common_omission :
    accepts green [(1,9)] [(1,9)] = true ∧
    accepts {green with registered := false} [(1,9)] [(1,9)] = false := by decide
end TraceEvolution
