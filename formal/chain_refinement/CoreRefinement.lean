import Lean

/-! The offline projection for one activation and Visit.
    Scope is checked at the JSON boundary. A plan consumes the permit, not a read,
    a send, a restart or a final observation. No business signoff is inferred. -/
namespace Chain.Core

inductive Phase where
  | empty | planned | started | delivered | review | committed
  deriving DecidableEq, Repr

inductive Row where
  | initial (attempt : String) (baseline : Nat)
  | start
  | delivered (request : String) (version : Nat)
  | review
  | read (request : String) (generation revision : Nat)
  | resume (key previous fresh : String) (generation requestSeq resolveSeq version : Nat)
  | commit
  deriving Repr

/-- The abstract ledger remembers the newest consumed case first. -/
structure Model where
  phase : Phase
  current : String
  generation : Nat
  baseline : Nat
  spent : List String
  deriving Repr

/-- Approval comes from a fixed set U. This transition system has no skip,
    delivery from an unplanned state or consumption on an unknown outcome. -/
inductive Legal (U : List String) : Model → Row → Model → Prop where
  | initial {s : Model} {a b} : s.phase = .empty → 0 < b →
      Legal U s (.initial a b) ⟨.planned, a, 1, b, s.spent⟩
  | start {s : Model} : s.phase = .planned → Legal U s .start { s with phase := .started }
  | delivered {s : Model} : s.phase = .started →
      Legal U s (.delivered s.current s.baseline) { s with phase := .delivered }
  | review {s : Model} : s.phase = .delivered → Legal U s .review { s with phase := .review }
  | read {s : Model} {r} : s.phase = .review → Legal U s (.read s.current s.generation r) s
  | resume {s : Model} {k a q r v} : s.phase = .review → k ∈ U → k ∉ s.spent → a ≠ s.current →
      s.baseline < q → q < r → r ≤ v →
      Legal U s (.resume k s.current a (s.generation + 1) q r v)
        ⟨.planned, a, s.generation + 1, v, k :: s.spent⟩
  | commit {s : Model} : s.phase = .delivered → Legal U s .commit { s with phase := .committed }

inductive Trace (U : List String) : Model → List Row → Model → Prop where
  | nil (s) : Trace U s [] s
  | cons {s x t xs u} : Legal U s x t → Trace U t xs u → Trace U s (x :: xs) u

/-- Concrete ledger projection. Consumed IDs are appended in WAL order.
    Readback CAS state and prior attempt IDs are hidden at the abstract boundary. -/
structure Cursor where
  phase : Phase := .empty
  attempt : String := ""
  generation : Nat := 0
  baseline : Nat := 0
  consumed : List String := []
  prior : List String := []
  revision : Nat := 0
  deriving Repr

def view (s : Cursor) : Model :=
  ⟨s.phase, s.attempt, s.generation, s.baseline, s.consumed.reverse⟩

def step (U : List String) (s : Cursor) : Row → Option Cursor
  | .initial a b =>
    if s.phase = .empty ∧ a ≠ "" ∧ 0 < b then
      some { s with phase := .planned, attempt := a, generation := 1, baseline := b }
    else none
  | .start => if s.phase = .planned then some { s with phase := .started } else none
  | .delivered a b =>
    if s.phase = .started ∧ a = s.attempt ∧ b = s.baseline then
      some { s with phase := .delivered }
    else none
  | .review => if s.phase = .delivered then some { s with phase := .review } else none
  | .read a g r =>
    if s.phase = .review ∧ a = s.attempt ∧ g = s.generation ∧ r = s.revision then
      some { s with revision := r + 1 }
    else none
  | .resume k p a g q r v =>
    if s.phase = .review ∧ p = s.attempt ∧ g = s.generation + 1 ∧
        k ∈ U ∧ k ∉ s.consumed ∧ a ≠ s.attempt ∧ a ∉ s.prior ∧ a ≠ "" ∧
        s.baseline < q ∧ q < r ∧ r ≤ v then
      some ⟨.planned, a, g, v, s.consumed ++ [k], s.attempt :: s.prior, 0⟩
    else none
  | .commit => if s.phase = .delivered then some { s with phase := .committed } else none

variable {U : List String} {s t : Cursor} {x : Row} {xs : List Row}

theorem forward (h : step U s x = some t) : Legal U (view s) x (view t) := by
  cases x <;> simp only [step] at h <;> split at h <;> simp only [Option.some.injEq, reduceCtorEq] at h <;>
    try contradiction
  all_goals subst t
  case initial.isTrue h => exact .initial h.1 h.2.2
  case start.isTrue h => exact .start h
  case delivered.isTrue h =>
    obtain ⟨ph, rfl, rfl⟩ := h
    exact .delivered ph
  case review.isTrue h => exact .review h
  case read.isTrue h =>
    obtain ⟨ph, rfl, rfl, _⟩ := h
    exact .read ph
  case resume.isTrue h =>
    obtain ⟨ph, rfl, rfl, authorized, fresh, diff, _, _, bq, qr, rv⟩ := h
    simp only [view, List.reverse_append, List.reverse_cons, List.reverse_nil, List.nil_append,
      List.cons_append]
    exact .resume ph authorized (by simpa [view] using fresh) diff bq qr rv
  case commit.isTrue h => exact .commit h

def replay (U : List String) (s : Cursor) (xs : List Row) : Option Cursor :=
  xs.foldlM (step U) s

theorem restart (U : List String) (s : Cursor) (pre post : List Row) :
    replay U s (pre ++ post) = (replay U s pre).bind (fun t => replay U t post) := by
  unfold replay
  rw [List.foldlM_append]
  rfl

theorem simulation (h : replay U s xs = some t) : Trace U (view s) xs (view t) := by
  induction xs generalizing s with
  | nil =>
    change some s = some t at h
    cases h
    exact .nil _
  | cons x xs ih =>
    change (step U s x).bind (fun u => replay U u xs) = some t at h
    cases e : step U s x with
    | none => simp [e] at h
    | some u =>
      rw [e] at h
      exact .cons (forward e) (ih h)

/-- Chronological count of actual permit-bearing plan appends, not distinct
    entries read from the final ledger. -/
def charge : Row → Option String
  | .resume k .. => some k
  | _ => none

def Valid (U : List String) (a : Model) := a.spent.Nodup ∧ a.spent ⊆ U

theorem conserve {a b : Model} (h : Trace U a xs b) (ha : Valid U a) :
    Valid U b ∧ b.spent = (xs.filterMap charge).reverse ++ a.spent := by
  induction h with
  | nil => exact ⟨ha, rfl⟩
  | @cons a x m xs b h _ ih =>
    have hm : Valid U m := by
      cases h <;> try exact ha
      case resume member fresh =>
        simp only [Valid, List.nodup_cons]
        exact ⟨⟨by assumption, ha.1⟩, List.cons_subset.mpr ⟨by assumption, ha.2⟩⟩
    obtain ⟨ok, eq⟩ := ih hm
    refine ⟨ok, ?_⟩
    rw [eq]
    cases h <;> rw [List.filterMap_cons] <;> simp [charge]

private theorem bounded {xs ys : List String} (nd : xs.Nodup) (sub : xs ⊆ ys) :
    xs.length ≤ ys.length := by
  induction xs generalizing ys with
  | nil => simp
  | cons a as ih =>
    obtain ⟨fresh, rest⟩ := List.nodup_cons.mp nd
    obtain ⟨mem, incl⟩ := List.cons_subset.mp sub
    have h := ih rest (ys := ys.erase a) (by
      intro k h
      exact (List.mem_erase_of_ne (show k ≠ a from by
        intro e
        exact fresh (e ▸ h))).mpr (incl h))
    rw [List.length_erase_of_mem mem] at h
    cases ys with
    | nil => simp at mem
    | cons _ _ => simpa using h

def blank : Cursor := {}

theorem finite_authorizations (h : replay U blank xs = some t) :
    (xs.filterMap charge).Nodup ∧ (xs.filterMap charge).length ≤ U.length := by
  have v : Valid U (view blank) := ⟨by simp [view, blank], by simp [view, blank]⟩
  obtain ⟨⟨nd, sub⟩, eq⟩ := conserve (simulation h) v
  have e : (view t).spent = (xs.filterMap charge).reverse := by simpa [blank, view] using eq
  have bound := bounded nd sub
  rw [e] at nd bound
  exact ⟨(List.reverse_perm _).nodup nd, by simpa using bound⟩

theorem append_preserves_consumption {pre post : List Row}
    (first : replay U blank pre = some s) (more : replay U blank (pre ++ post) = some t) :
    ∃ newIds, t.consumed = s.consumed ++ newIds ∧ ∀ k ∈ newIds, k ∉ s.consumed := by
  rw [restart, first] at more
  have v : Valid U (view blank) := ⟨by simp [view, blank], by simp [view, blank]⟩
  have mid := (conserve (simulation first) v).1
  have rest : replay U s post = some t := more
  obtain ⟨⟨nd,_⟩,eq⟩ := conserve (simulation rest) mid
  have join := congrArg List.reverse eq
  simp only [view, List.reverse_reverse, List.reverse_append] at join
  have valid : t.consumed.Nodup := (List.reverse_perm _).nodup nd
  rw [join] at valid
  refine ⟨_, join, ?_⟩
  intro k new old
  have bad := (List.pairwise_append.mp valid).2.2 k old k new
  exact bad rfl

end Chain.Core
