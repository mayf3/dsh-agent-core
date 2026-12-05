import Std

/-
The pure ordering slice of packages/scheduler/src/admission-order.js.
Nat job identities are injective, stable definition ordinals in one epoch.
History is chronological: snoc is the authoritative occurrence-array push.
The executable helper uses index / -1; this model adds one to both keys.
No clock, eligibility decision, IO, lease or resource guarantee is assumed proved.
-/
namespace SchedulerAdmission

inductive History where
  | empty
  | snoc (prior : History) (job : Nat)
  deriving Repr, DecidableEq

def History.length : History → Nat
  | .empty => 0
  | .snoc prior _ => prior.length + 1

def History.toList : History → List Nat
  | .empty => []
  | .snoc prior job => prior.toList ++ [job]

def latest : History → Nat → Nat
  | .empty, _ => 0
  | .snoc prior admitted, job => if admitted = job then prior.length + 1 else latest prior job

-- This is the chronological array loop: index starts at zero; matching
-- entries overwrite earlier matches. The stored comparison key is index + 1.
def scanStep (job : Nat) (state : Nat × Nat) (entry : Nat) : Nat × Nat :=
  (state.1 + 1, if entry = job then state.1 + 1 else state.2)

theorem scan_is_latest (h : History) (job : Nat) :
    h.toList.foldl (scanStep job) (0, 0) = (h.length, latest h job) := by
  induction h with
  | empty => rfl
  | snoc prior admitted ih =>
    simp [History.toList, List.foldl_append, ih, scanStep, History.length, latest]

theorem length_is_array_length (h : History) : h.toList.length = h.length := by
  induction h with
  | empty => rfl
  | snoc h c ih => simp [History.toList, History.length, ih]

theorem latest_le_length (h : History) (job : Nat) : latest h job ≤ h.length := by
  induction h with
  | empty => simp [latest, History.length]
  | snoc h c ih =>
    simp only [latest, History.length]
    split <;> omega

theorem never_admitted_iff_zero (h : History) (job : Nat) :
    latest h job = 0 ↔ job ∉ h.toList := by
  induction h with
  | empty => simp [latest, History.toList]
  | snoc prior admitted ih =>
    by_cases he : admitted = job
    · subst admitted
      simp [latest, History.toList]
    · have hj : job ≠ admitted := Ne.symm he
      simp [latest, History.toList, he, hj, ih]

def Ahead (h : History) (a b : Nat) : Prop :=
  latest h a < latest h b ∨ (latest h a = latest h b ∧ a < b)

instance (h : History) (a b : Nat) : Decidable (Ahead h a b) :=
  inferInstanceAs (Decidable (_ ∨ _))

def NoLater (h : History) (a b : Nat) : Prop := Ahead h a b ∨ a = b

instance (h : History) (a b : Nat) : Decidable (NoLater h a b) :=
  inferInstanceAs (Decidable (_ ∨ _))

def signedKey (h : History) (j : Nat) : Int := (latest h j : Int) - 1

theorem signed_comparator_equivalent (h : History) (a b : Nat) :
    (signedKey h a < signedKey h b ∨
      (signedKey h a = signedKey h b ∧ a < b)) ↔ Ahead h a b := by
  unfold signedKey Ahead
  omega

theorem ahead_irrefl (h : History) (j : Nat) : ¬ Ahead h j j := by
  simp [Ahead]

theorem noLater_refl (h : History) (j : Nat) : NoLater h j j := Or.inr rfl

theorem noLater_total (h : History) (a b : Nat) : NoLater h a b ∨ NoLater h b a := by
  unfold NoLater Ahead
  omega

theorem noLater_trans (h : History) (a b c : Nat)
    (ab : NoLater h a b) (bc : NoLater h b c) : NoLater h a c := by
  rcases ab with ab | rfl
  · rcases bc with bc | rfl
    · left
      unfold Ahead at *
      omega
    · exact Or.inl ab
  · exact bc

theorem ahead_of_noLater_ne (h : History) (a b : Nat)
    (hab : NoLater h a b) (hne : a ≠ b) : Ahead h a b := by
  exact hab.resolve_right hne

theorem admitted_moves_behind (h : History) (target competitor : Nat)
    (hne : competitor ≠ target) : Ahead (.snoc h competitor) target competitor := by
  have bound := latest_le_length h target
  simp [Ahead, latest, hne]
  omega

theorem ahead_after_append (h : History) (target competitor j : Nat)
    (hne : competitor ≠ target) :
    Ahead (.snoc h competitor) j target ↔ j ≠ competitor ∧ Ahead h j target := by
  by_cases hj : j = competitor
  · subst j
    have bound := latest_le_length h target
    simp [Ahead, latest, hne]
    omega
  · have hcj : competitor ≠ j := Ne.symm hj
    simp [Ahead, latest, hne, hcj, hj]

theorem remaining_pair_unchanged (h : History) (c a b : Nat)
    (ha : c ≠ a) (hb : c ≠ b) :
    Ahead (.snoc h c) a b ↔ Ahead h a b := by
  simp [Ahead, latest, ha, hb]

def appendMany : History → List Nat → History
  | h, [] => h
  | h, c :: rest => appendMany (.snoc h c) rest

theorem latest_appendMany_unchanged (served : List Nat) (h : History) (j : Nat)
    (hj : j ∉ served) : latest (appendMany h served) j = latest h j := by
  induction served generalizing h with
  | nil => rfl
  | cons c rest ih =>
    have hrest : j ∉ rest := fun hm => hj (List.mem_cons_of_mem c hm)
    have hc : c ≠ j := by intro he; subst c; exact hj (List.mem_cons_self)
    simp [appendMany, ih (.snoc h c) hrest, latest, hc]

theorem batch_remaining_order_unchanged (served : List Nat) (h : History) (a b : Nat)
    (ha : a ∉ served) (hb : b ∉ served) :
    Ahead (appendMany h served) a b ↔ Ahead h a b := by
  simp [Ahead, latest_appendMany_unchanged served h a ha,
    latest_appendMany_unchanged served h b hb]

def waitingRank : List Nat → History → Nat → Nat
  | [], _, _ => 0
  | j :: rest, h, target => (if Ahead h j target then 1 else 0) + waitingRank rest h target

theorem rank_does_not_increase (population : List Nat) (h : History) (target c : Nat)
    (hne : c ≠ target) :
    waitingRank population (.snoc h c) target ≤ waitingRank population h target := by
  induction population with
  | nil => simp [waitingRank]
  | cons j rest ih =>
    simp only [waitingRank]
    have hj := ahead_after_append h target c j hne
    split <;> split <;> simp_all <;> omega

theorem rank_strictly_decreases (population : List Nat) (h : History) (target c : Nat)
    (hc : c ∈ population) (before : Ahead h c target) :
    waitingRank population (.snoc h c) target < waitingRank population h target := by
  have hne : c ≠ target := by intro he; subst c; exact ahead_irrefl h target before
  induction population with
  | nil => simp at hc
  | cons j rest ih =>
    rcases List.mem_cons.mp hc with he | hm
    · subst j
      have mono := rank_does_not_increase rest h target c hne
      have after : ¬ Ahead (.snoc h c) c target := by
        simp [ahead_after_append h target c c hne]
      simp [waitingRank, before, after]
      omega
    · have strict := ih hm
      have hj := ahead_after_append h target c j hne
      simp only [waitingRank]
      split <;> split <;> simp_all <;> omega

theorem rank_le_length (population : List Nat) (h : History) (target : Nat) :
    waitingRank population h target ≤ population.length := by
  induction population with
  | nil => simp [waitingRank]
  | cons j rest ih =>
    simp only [waitingRank, List.length_cons]
    split <;> omega

theorem rank_lt_population (population : List Nat) (h : History) (target : Nat)
    (ht : target ∈ population) : waitingRank population h target < population.length := by
  induction population with
  | nil => simp at ht
  | cons j rest ih =>
    rcases List.mem_cons.mp ht with he | hm
    · subst j
      have bound := rank_le_length rest h target
      simp [waitingRank, ahead_irrefl]
      omega
    · have strict := ih hm
      simp only [waitingRank, List.length_cons]
      split <;> omega

-- A pure model of taking the first job in the helper's total order.
-- Unlike the rank theorem, the minimum-order property is proved here.
def oldest (h : History) : List Nat → Option Nat
  | [] => none
  | a :: rest =>
    match oldest h rest with
    | none => some a
    | some b => if NoLater h a b then some a else some b

theorem oldest_none_iff (h : History) (xs : List Nat) : oldest h xs = none ↔ xs = [] := by
  cases xs with
  | nil => simp [oldest]
  | cons a rest =>
    simp only [oldest]
    cases oldest h rest <;> simp
    split <;> simp

theorem oldest_correct (h : History) (xs : List Nat) (c : Nat)
    (selected : oldest h xs = some c) :
    c ∈ xs ∧ ∀ j ∈ xs, NoLater h c j := by
  induction xs generalizing c with
  | nil => simp [oldest] at selected
  | cons a rest ih =>
    cases hr : oldest h rest with
    | none =>
      have hempty := (oldest_none_iff h rest).mp hr
      subst rest
      simp [oldest] at selected
      subst c
      refine ⟨List.mem_cons_self, ?_⟩
      intro j hj
      have he : j = a := by simpa using hj
      subst j
      exact noLater_refl h a
    | some b =>
      have hb := ih b hr
      by_cases hab : NoLater h a b
      · simp [oldest, hr, hab] at selected
        subst c
        refine ⟨List.mem_cons_self, ?_⟩
        intro j hj
        rcases List.mem_cons.mp hj with he | hm
        · subst j; exact noLater_refl h a
        · exact noLater_trans h a b j hab (hb.2 j hm)
      · simp [oldest, hr, hab] at selected
        subst c
        refine ⟨List.mem_cons_of_mem a hb.1, ?_⟩
        intro j hj
        rcases List.mem_cons.mp hj with he | hm
        · subst j; exact (noLater_total h a b).resolve_left hab
        · exact hb.2 j hm

theorem zero_rank_selected_target (population candidates : List Nat) (h : History)
    (target c : Nat) (within : ∀ j ∈ candidates, j ∈ population)
    (eligible : target ∈ candidates) (selected : oldest h candidates = some c)
    (zero : waitingRank population h target = 0) : c = target := by
  by_cases he : c = target
  · exact he
  · have minimum := oldest_correct h candidates c selected
    have before := ahead_of_noLater_ne h c target (minimum.2 target eligible) he
    have decrease := rank_strictly_decreases population h target c (within c minimum.1) before
    omega

-- Each event is a successful non-deduplicated append while target waits.
-- candidates are the remaining eligible/admissible jobs, not all definitions.
-- The target must stay in that set. A selected target is not a competing step.
inductive WaitingTrace (population : List Nat) (target : Nat) : History → List Nat → Prop
  | done (h : History) : WaitingTrace population target h []
  | step (h : History) (c : Nat) (candidates tail : List Nat)
      (within : ∀ j ∈ candidates, j ∈ population)
      (targetEligible : target ∈ candidates)
      (selected : oldest h candidates = some c)
      (competitor : c ≠ target)
      (rest : WaitingTrace population target (.snoc h c) tail) :
      WaitingTrace population target h (c :: tail)

theorem competing_admissions_bounded_by_rank (population : List Nat) (target : Nat)
    (h : History) (trace : List Nat) (valid : WaitingTrace population target h trace) :
    trace.length ≤ waitingRank population h target := by
  induction valid with
  | done h => simp
  | step h c candidates tail within targetEligible selected competitor rest ih =>
    have minimum := oldest_correct h candidates c selected
    have before := ahead_of_noLater_ne h c target (minimum.2 target targetEligible) competitor
    have decrease := rank_strictly_decreases population h target c (within c minimum.1) before
    simp only [List.length_cons]
    omega

theorem at_most_N_minus_one_competing_admissions (population : List Nat) (target : Nat)
    (h : History) (trace : List Nat) (ht : target ∈ population)
    (valid : WaitingTrace population target h trace) : trace.length ≤ population.length - 1 := by
  have bound := competing_admissions_bounded_by_rank population target h trace valid
  have small := rank_lt_population population h target ht
  omega

-- A fresh job is ahead of any previously admitted target, regardless of its
-- later definition ordinal. Finite stable population is therefore essential.
theorem fresh_before_returning (h : History) (fresh target : Nat)
    (hfresh : latest h fresh = 0) (hreturn : 0 < latest h target) : Ahead h fresh target := by
  unfold Ahead
  omega

def newcomerHistory : Nat → History
  | 0 => .snoc .empty 0
  | n + 1 => .snoc (newcomerHistory n) (n + 1)

theorem newcomer_history_length (n : Nat) : (newcomerHistory n).length = n + 1 := by
  induction n with
  | zero => rfl
  | succ n ih => simp [newcomerHistory, History.length, ih]

theorem newcomer_latest (n j : Nat) :
    latest (newcomerHistory n) j = if j ≤ n then j + 1 else 0 := by
  induction n with
  | zero =>
    simp only [newcomerHistory, latest, History.length]
    split <;> split <;> omega
  | succ n ih =>
    simp only [newcomerHistory, latest, newcomer_history_length]
    by_cases he : n + 1 = j
    · subst j; simp
    · simp only [if_neg he, ih]
      by_cases hj : j ≤ n
      · have hsucc : j ≤ n + 1 := by omega
        simp [hj, hsucc]
      · have hsucc : ¬ j ≤ n + 1 := by omega
        simp [hj, hsucc]

theorem newcomer_ahead_iff (n j : Nat) : Ahead (newcomerHistory n) j 0 ↔ n < j := by
  simp only [Ahead, newcomer_latest]
  split <;> simp_all <;> omega

theorem rank_zero_of_none_ahead (population : List Nat) (h : History) (target : Nat)
    (hnone : ∀ j ∈ population, ¬ Ahead h j target) : waitingRank population h target = 0 := by
  induction population with
  | nil => rfl
  | cons j rest ih =>
    have hj := hnone j List.mem_cons_self
    have hr : ∀ k ∈ rest, ¬ Ahead h k target := fun k hk => hnone k (List.mem_cons_of_mem j hk)
    simp [waitingRank, hj, ih hr]

theorem rank_append (as bs : List Nat) (h : History) (target : Nat) :
    waitingRank (as ++ bs) h target = waitingRank as h target + waitingRank bs h target := by
  induction as with
  | nil => simp [waitingRank]
  | cons a rest ih => simp [waitingRank, ih, Nat.add_assoc]

theorem newcomer_served_population_rank_zero (n : Nat) :
    waitingRank (List.range (n + 1)) (newcomerHistory n) 0 = 0 := by
  apply rank_zero_of_none_ahead
  intro j hj
  have bound := List.mem_range.mp hj
  rw [newcomer_ahead_iff]
  omega

theorem newcomer_waiting_rank_one (n : Nat) :
    waitingRank (List.range (n + 2)) (newcomerHistory n) 0 = 1 := by
  rw [show n + 2 = (n + 1) + 1 by omega, List.range_succ, rank_append]
  simp [newcomer_served_population_rank_zero, waitingRank, newcomer_ahead_iff]

theorem newcomer_selected_forever (n : Nat) :
    oldest (newcomerHistory n) (List.range (n + 2)) = some (n + 1) := by
  cases hs : oldest (newcomerHistory n) (List.range (n + 2)) with
  | none =>
    have empty := (oldest_none_iff (newcomerHistory n) _).mp hs
    have hm : 0 ∈ List.range (n + 2) := List.mem_range.mpr (by omega)
    rw [empty] at hm
    contradiction
  | some c =>
    have hc := oldest_correct (newcomerHistory n) _ c hs
    have cmem := List.mem_range.mp hc.1
    have minimum := hc.2 (n + 1) (List.mem_range.mpr (by omega))
    have keyc := newcomer_latest n c
    have keyfresh : latest (newcomerHistory n) (n + 1) = 0 := by
      rw [newcomer_latest]; simp
    have ceq : c = n + 1 := by
      by_cases hne : c = n + 1
      · exact hne
      have cle : c ≤ n := by omega
      rw [if_pos cle] at keyc
      unfold NoLater Ahead at minimum
      rw [keyc, keyfresh] at minimum
      omega
    simp [ceq]

theorem newcomer_replenishes_rank (n : Nat) :
    waitingRank (List.range (n + 2)) (.snoc (newcomerHistory n) (n + 1)) 0 = 0 ∧
    waitingRank (List.range (n + 3)) (.snoc (newcomerHistory n) (n + 1)) 0 = 1 := by
  change waitingRank (List.range (n + 2)) (newcomerHistory (n + 1)) 0 = 0 ∧
    waitingRank (List.range (n + 3)) (newcomerHistory (n + 1)) 0 = 1
  exact ⟨newcomer_served_population_rank_zero (n + 1), newcomer_waiting_rank_one (n + 1)⟩

end SchedulerAdmission
