import Composition

/- The sealed native directory supplies an anchor and an exclusive upper
   bound, not a list copied from returned rows. An interval can be a full
   session including its header, one retry stream, or all consecutive chunks
   of a particular raw tool input/output. Separate stages use separate keys. -/
namespace WTI

variable {K V : Type} {n : Native K V}

inductive Leads (n : Native K V) (start : K) : K → Prop where
  | refl : Leads n start start
  | step {u v} : Leads n start u → n.requiresChild u v → Leads n start v

theorem follow_chain {u v} (path : Leads n u v) (start : Reaches n u) : Reaches n v := by
  induction path with
  | refl => exact start
  | step _ edge prior => exact .next prior edge

structure Interval (K : Type) where
  anchor : K
  bound : Nat
  slot : Nat → K

structure Sealed (n : Native K V) (s : Interval K) : Prop where
  registered : Reaches n s.anchor
  start : 0 < s.bound → Leads n s.anchor (s.slot 0)
  successor : ∀ i, i + 1 < s.bound → Leads n (s.slot i) (s.slot (i + 1))
  distinct : ∀ i j, i < s.bound → j < s.bound → s.slot i = s.slot j → i = j

variable {s : Interval K} {c : Cut K V}

def slots (s : Interval K) := (List.range s.bound).map s.slot

theorem interval_reachable (sealed : Sealed n s) {i} (before : i < s.bound) :
    Reaches n (s.slot i) := by
  induction i with
  | zero => exact follow_chain (sealed.start before) sealed.registered
  | succ i ih => exact follow_chain (sealed.successor i before) (ih (by omega))

theorem slot_unique (sealed : Sealed n s) : (slots s).Nodup := by
  apply List.pairwise_map.mpr
  exact List.Pairwise.imp_of_mem (fun a b h eq =>
    h (sealed.distinct _ _ (List.mem_range.mp a) (List.mem_range.mp b) eq)) List.nodup_range

theorem no_skipped_generation (sealed : Sealed c.native s)
    {i} (before : i < s.bound) (gap : ¬Has (result c) (s.slot i)) : ¬Verified c := by
  intro issued
  exact gap (every_descendant (assembled issued).1 (assembled issued).2
    (interval_reachable sealed before))

variable [BEq K] [LawfulBEq K]

theorem ordered_interval (ok : Verified c) (sealed : Sealed c.native s) :
    orderedRead c (slots s) =
      (List.range s.bound).map (fun i => some (c.native.fact (s.slot i))) := by
  have covered : ∀ k ∈ slots s, Reaches c.native k := by
    intro k h
    obtain ⟨i,mem,rfl⟩ := List.mem_map.mp h
    exact interval_reachable sealed (List.mem_range.mp mem)
  rw [whole_ordered_session ok _ covered,slots,List.map_map]
  rfl

def reassemble (c : Cut K V) (s : Interval K) (bytes : V → List UInt8) :=
  ((orderedRead c (slots s)).filterMap id).flatMap bytes

theorem all_original_bytes (ok : Verified c) (sealed : Sealed c.native s)
    (bytes : V → List UInt8) :
    reassemble c s bytes = (List.range s.bound).flatMap (fun i => bytes (c.native.fact (s.slot i))) := by
  unfold reassemble
  rw [ordered_interval ok sealed]
  let f := fun i => c.native.fact (s.slot i)
  have eq : (List.range s.bound).map (fun i => some (c.native.fact (s.slot i))) =
      ((List.range s.bound).map f).map some := by rw [List.map_map]; rfl
  rw [eq,List.filterMap_map]
  change (List.filterMap some _).flatMap bytes = _
  rw [List.filterMap_some,List.flatMap_map]

theorem no_truncated_output (sealed : Sealed c.native s) (bytes : V → List UInt8)
    (truncated : (reassemble c s bytes).length <
      ((List.range s.bound).flatMap (fun i => bytes (c.native.fact (s.slot i)))).length) :
    ¬Verified c := by
  intro ok
  rw [all_original_bytes ok sealed] at truncated
  exact Nat.lt_irrefl _ truncated

end WTI
