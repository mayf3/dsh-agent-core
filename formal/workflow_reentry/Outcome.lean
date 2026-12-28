/-
  WEC5 counts durable generations, even across restart. These observations
  cannot grant retry, close an obligation, or change a service receipt. We
  refine only the *negative* admission check and original-outcome protection.
  Unknowns and contradictions are not evidence of a zero effect.
-/
namespace ExecutionOutcome

inductive Phase | beforePlan | afterPlan | dispatched deriving DecidableEq
inductive Effect | absent | unknown | provenZero | signedCommit deriving DecidableEq
inductive Outcome | dependency | noCommit | unknown | committed | exhausted deriving DecidableEq
structure Evidence where
  phase : Phase
  dependencyHeld : Bool
  executionObserved : Bool
  exactTerminal : Bool
  effect : Effect
  exactIdentity : Bool
  remaining : Nat

def classify (e : Evidence) : Outcome :=
  if e.exactIdentity = false then .unknown
  else if e.phase = .beforePlan then
    if e.dependencyHeld ∧ ¬e.executionObserved ∧ ¬e.exactTerminal ∧ e.effect = .absent
    then .dependency else .unknown
  else if e.phase = .dispatched ∧ e.effect = .signedCommit then .committed
  else if e.phase = .dispatched ∧ e.executionObserved ∧ e.exactTerminal ∧ e.effect = .provenZero then
    if e.remaining = 0 then .exhausted else .noCommit
  else .unknown

theorem blockedBefore (e : Evidence) (h : classify e = .dependency) :
    e.phase = .beforePlan ∧ e.exactIdentity ∧ e.dependencyHeld ∧
      ¬e.executionObserved ∧ ¬e.exactTerminal ∧ e.effect = .absent := by
  unfold classify at h
  split at h <;> simp_all
  split at h
  · split at h <;> simp_all
  · split at h <;> simp_all
    split at h <;> simp_all
    split at h <;> simp_all

theorem evidenceForRetry (e : Evidence) (h : classify e = .noCommit ∨ classify e = .exhausted) :
    e.phase = .dispatched ∧ e.exactIdentity ∧ e.executionObserved ∧ e.exactTerminal ∧
    e.effect = .provenZero ∧ (classify e = .exhausted ↔ e.remaining = 0) := by
  unfold classify at *
  split at h <;> simp_all
  split at h
  · split at h <;> simp_all
  · split at h <;> simp_all
    split at h <;> simp_all

theorem accepted (e : Evidence) (id : e.exactIdentity) (sent : e.phase = .dispatched)
    (receipt : e.effect = .signedCommit) : classify e = .committed := by
  simp [classify, id, sent, receipt]

theorem lost (e : Evidence) (h : e.effect = .unknown) : classify e = .unknown := by
  simp [classify, h]

theorem noRetroactiveCredit (e : Evidence) (h : e.phase ≠ .beforePlan) :
    classify e ≠ .dependency := fun c => h (blockedBefore e c).1

-- Three cuts. A hold after the append fences sending but does not undo
-- the plan, restore its consumed permit or increase the visit's budget.
structure Cut where
  canonical : Bool
  preflight : Bool
  locked : Bool
  finalCheck : Bool

def plan (c : Cut) : Bool := c.canonical && c.preflight && c.locked
def send (c : Cut) : Bool := plan c && c.finalCheck
def charged (n : Nat) (c : Cut) := if plan c then n + 1 else n

theorem noBurn (n : Nat) (c : Cut) (h : ¬c.preflight ∨ ¬c.locked) :
    charged n c = n ∧ send c = false := by
  rcases h with h | h <;> simp [charged, send, plan, h]

theorem noRefund (n : Nat) (c : Cut) (h : plan c) (s : ¬c.finalCheck) :
    charged n c = n + 1 ∧ send c = false := by simp [charged, send, h, s]

theorem authority (c : Cut) (h : send c) :
    c.canonical ∧ c.preflight ∧ c.locked ∧ c.finalCheck := by
  simpa [send, plan, and_assoc] using h

-- An additional veto cannot grant execution. Prior guards include the
-- existing observer, custody and business conditions. A new dependency
-- may inhibit launching work but cannot inhibit settling existing debt.
inductive Use | launch | readback | escalate
structure Route where
  codex : Bool
  plugin : Bool
  bound : Bool

def coherent (r : Route) : Bool :=
  (!r.codex && !r.plugin) || (r.codex && r.plugin && r.bound)

-- One valid independent route leaves selection to Router. A missing
-- binding is not an independent route, even in a longer chain.
def routeClear (rs : List Route) (available : Bool) : Bool :=
  !rs.isEmpty && rs.all coherent && (available || rs.any (fun r => !r.codex))

def keep (use : Use) (prior : Bool) (rs : List Route) (available : Bool) : Bool :=
  prior && match use with
  | .launch => routeClear rs available
  | .readback | .escalate => true

theorem preservesDebt (prior : Bool) (rs : List Route) (available : Bool) :
    keep .readback prior rs available = prior ∧ keep .escalate prior rs available = prior := by
  simp [keep]

theorem preservesFence (u : Use) (rs : List Route) (available : Bool) :
    keep u false rs available = false := by simp [keep]

theorem requiresBinding (rs : List Route) (r : Route) (a p : Bool)
    (h : keep .launch p rs a) (member : r ∈ rs) (provider : r.codex) :
    r.plugin ∧ r.bound := by
  simp only [keep, routeClear, Bool.and_eq_true] at h
  have valid : coherent r := by
    have all := h.2.1.2
    clear h
    induction member with
    | head =>
      rw [List.all_cons, Bool.and_eq_true] at all
      exact all.1
    | tail _ _ ih =>
      rw [List.all_cons, Bool.and_eq_true] at all
      exact ih all.2
  simpa [coherent, provider] using valid

theorem independentWitness (rs : List Route) (p : Bool) (h : keep .launch p rs false) :
    ∃ r ∈ rs, r.codex = false := by
  simp only [keep, routeClear, Bool.and_eq_true, Bool.false_or] at h
  have any := h.2.2
  clear h
  induction rs with
  | nil => contradiction
  | cons r rs ih =>
    rw [List.any_cons, Bool.or_eq_true] at any
    rcases any with here | rest
    · exact ⟨r, .head _, by simpa using here⟩
    · obtain ⟨s, member, independent⟩ := ih rest
      exact ⟨s, .tail _ member, independent⟩

-- CTR-WEC1-005. A durable stale settlement may predate the successful
-- handoff. A matching local hint permits a *check* after model refusal.
-- Only the replayed row and current policy can establish the debt.
structure Debt where
  hint : Bool
  exactReplay : Bool
  stale : Bool
  custody : Bool
  generation : Nat
  limit : Option Nat
  recorded : Bool
  spent : Bool

def exhausted (d : Debt) : Bool :=
  match d.limit with
  | some k => 0 < k && k ≤ d.generation
  | none => false

def owed (d : Debt) : Bool :=
  d.exactReplay && d.stale && d.custody && exhausted d && !d.recorded && !d.spent

-- Model failure need not block the locked check. It still vetoes the
-- plan, including if the limit or the generation changed before replay.
def inspect (d : Debt) (c : Cut) := c.preflight || d.hint
def handoff (d : Debt) (c : Cut) := inspect d c && owed d
def automatic (d : Debt) (c : Cut) : Cut :=
  { c with canonical := c.canonical && d.limit.any (fun k => d.generation < k) }

theorem debtIndependent (d : Debt) (c : Cut) (h : d.hint) :
    handoff d c = true ↔ d.exactReplay ∧ d.stale ∧ d.custody ∧
      exhausted d ∧ ¬d.recorded ∧ ¬d.spent := by
  simp [handoff, inspect, h, owed, and_assoc]

theorem checkOnly (d : Debt) (c : Cut) (h : ¬c.preflight) :
    send (automatic d c) = false ∧ charged d.generation (automatic d c) = d.generation := by
  simp [automatic, send, charged, plan, h]

theorem exhaustedCannotLaunch (d : Debt) (c : Cut) (h : exhausted d) :
    send (automatic d c) = false ∧ charged d.generation (automatic d c) = d.generation := by
  cases l : d.limit with
  | none => simp [exhausted, l] at h
  | some k =>
    simp [exhausted, l] at h
    have bound : ¬d.generation < k := Nat.not_lt.mpr h.2
    simp [automatic, send, charged, plan, l, bound]

theorem oneRequestPerPass (d : Debt) (c : Cut) :
    handoff { d with spent := true } c = false ∧
    handoff { d with spent := false, recorded := true } c = false := by
  simp [handoff, owed]

-- One permanent local notification key per dependency generation. In the
-- implementation each publication linearizes at an exclusive same-dir link.
inductive Event | hold | restart | clear deriving DecidableEq
def notices (seen : Bool) : List Event → Nat
  | [] => 0
  | .hold :: xs => (if seen then 0 else 1) + notices true xs
  | _ :: xs => notices seen xs

theorem neverReopen (xs : List Event) : notices true xs = 0 := by
  induction xs with
  | nil => rfl
  | cons x _ ih => cases x <;> simp [notices, ih]

theorem once (xs : List Event) : notices false xs ≤ 1 := by
  induction xs with
  | nil => decide +revert
  | cons x _ ih => cases x <;> simp [notices, neverReopen, ih]

theorem controls :
    classify ⟨.dispatched,false,true,true,.provenZero,true,1⟩ = .noCommit ∧
    classify ⟨.dispatched,false,true,true,.provenZero,true,0⟩ = .exhausted ∧
    classify ⟨.beforePlan,true,false,false,.absent,true,0⟩ = .dependency ∧
    notices false [.hold, .restart, .clear, .hold] = 1 ∧
    send ⟨true,true,true,true⟩ := by decide

end ExecutionOutcome
