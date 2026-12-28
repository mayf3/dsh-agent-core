import Std

/- The lost-reply problem. One append-only execution history and two
   independent observations. A durable handoff is an acknowledgement of
   existing work only. A delivery, permit, or business result is different. -/
namespace WorkflowRestart

structure Slot where
  caller : Nat
  key : Nat
  instanceId : Nat
  visit : Nat
  dispatch : Nat
  generation : Nat
  attempted : Nat
  reason : Nat
  deriving DecidableEq, Repr

structure Origin where
  slot : Slot
  before : Nat
  target : Nat
  deriving DecidableEq, Repr

structure Receipt where
  slot : Slot
  version : Nat
  event : Nat
  assistance : Nat
  owner : Nat
  deriving DecidableEq, Repr

-- These identifiers stand for equality of full canonical values. The
-- calling principal is bound by the issuer, never by an Agent argument.
def accepts (a : Origin) (r : Receipt) : Bool :=
  decide (a.slot = r.slot) && r.version == a.before + 1 && r.event == r.version

theorem exactSlot (a : Origin) (r : Receipt) :
    accepts a r = true ↔ a.slot = r.slot ∧ r.version = a.before + 1 ∧ r.event = r.version := by
  simp [accepts, and_assoc]

-- If both runs have the same local observations after a crash, a rule
-- using only those observations cannot distinguish two issuing clients.
theorem missingKey (f : Origin → Nat → Bool) (a : Origin) (r : Receipt)
    (h : accepts a r = true) (fresh : Nat) (ne : fresh ≠ a.slot.key) :
    let other := { r with slot := { r.slot with key := fresh } }
    f a r.version ≠ accepts a r ∨ f a other.version ≠ accepts a other := by
  intro other
  by_cases h₁ : f a r.version = true
  · right
    intro he
    have h₂ : accepts a other = true := he.symm.trans h₁
    have eq := congrArg Slot.key ((exactSlot a other).mp h₂).1
    exact ne eq.symm
  · exact Or.inl (fun x => h₁ (x.trans h))

structure Wake where
  assistance : Nat
  agent : Nat
  session : Nat
  deriving DecidableEq, Repr

inductive Index
  | absent
  | uncertain
  | active (key : Wake)
  | settled (key : Wake)
  deriving Repr, DecidableEq

def admittedKey (k : Wake) : Index → Bool
  | .active v | .settled v => decide (v = k)
  | _ => false

theorem positiveOnly (k : Wake) (i : Index) :
    admittedKey k i = true ↔ i = .active k ∨ i = .settled k := by
  cases i <;> simp [admittedKey]

-- Absence after eviction and genuine non-admission are indistinguishable.
inductive History | noSend | lost | kept (w : Wake)
def lookup : History → Index
  | .noSend | .lost => .absent
  | .kept w => .settled w

theorem cannotResend (policy : Index → Bool) (safe : policy (lookup .lost) = false) :
    policy (lookup .noSend) ≠ true ∧ ∀ k, admittedKey k (lookup .lost) = false := by
  simp [lookup] at safe
  simp [lookup, safe, admittedKey]

-- Only an authorized Owner detail supplies the inner request id and
-- cohort. Neither crosses the issuer-facing receipt boundary.
structure OwnerView where
  publicFacts : Receipt
  inner : Nat
  cohort : Nat
  deriving DecidableEq, Repr

structure Sample where
  pinned : OwnerView
  projected : Option Receipt
  owner1 : Option OwnerView
  owner2 : Option OwnerView
  owner3 : Option OwnerView
  assigned : Nat
  agent : Nat
  routed : Index
  openNow : Bool
  unpaused : Bool
  capReached : Bool
  compareAndSwap : Bool

def qualify (a : Origin) (s : Sample) (r : Receipt) : Bool :=
  accepts a r && s.capReached && s.unpaused && s.openNow && s.assigned == a.target &&
  decide (s.pinned.publicFacts = r) &&
  decide (s.owner1 = some s.pinned) && decide (s.owner2 = some s.pinned) &&
  admittedKey ⟨r.assistance, s.agent, 0⟩ s.routed &&
  decide (s.owner3 = some s.pinned) && s.compareAndSwap

def result (a : Origin) (s : Sample) : Option Receipt :=
  s.projected.filter (qualify a s)

theorem sufficientAndNecessary (a : Origin) (s : Sample) (r : Receipt) :
    result a s = some r ↔ s.projected = some r ∧ accepts a r = true ∧
    s.capReached = true ∧ s.unpaused = true ∧ s.openNow = true ∧ s.assigned = a.target ∧
    s.pinned.publicFacts = r ∧ s.owner1 = some s.pinned ∧ s.owner2 = some s.pinned ∧
    (s.routed = .active ⟨r.assistance, s.agent, 0⟩ ∨
     s.routed = .settled ⟨r.assistance, s.agent, 0⟩) ∧
    s.owner3 = some s.pinned ∧ s.compareAndSwap = true := by
  simp [result, qualify, positiveOnly, and_assoc]

theorem afterLoss (a : Origin) (s : Sample)
    (h : s.projected = none ∨ s.owner3 = none ∨ s.routed = .absent ∨
     s.routed = .uncertain ∨ s.compareAndSwap = false) :
    result a s = none := by
  cases e : result a s with
  | none => rfl
  | some r =>
    have ok := (sufficientAndNecessary _ _ _).mp e
    rcases h with h|h|h|h|h <;> simp [h] at ok

def valid (a : Origin) (r : Receipt) (agent : Nat) : Sample :=
  let p : OwnerView := ⟨r, 1, 2⟩
  ⟨p, some r, some p, some p, some p, a.target, agent, .settled ⟨r.assistance, agent, 0⟩,
   true, true, true, true⟩

theorem settledRecovers (a : Origin) (r : Receipt) (agent : Nat) (eq : accepts a r = true) :
    result a (valid a r agent) = some r := by
  simp [sufficientAndNecessary, valid, eq]

-- The projection of a pair of Router reads is weaker than observing
-- the original send. A reservation, request id, or state label is insufficient.
structure Native where
  byKey : Option Wake
  byHandle : Option Wake
  sameTurn : Bool
  pending : Bool
  settled : Bool
  message : Bool
  negative : Bool

def authenticated (n : Native) : Index :=
  match n.byKey with
  | none => .absent
  | some w =>
    if n.byHandle = some w ∧ n.sameTurn ∧ n.message ∧ ¬n.negative then
      if n.pending && !n.settled then .active w
      else if n.settled && !n.pending then .settled w
      else .uncertain
    else .uncertain

theorem nativeProof (n : Native) (k : Wake) (ok : admittedKey k (authenticated n) = true) :
    n.byKey = some k ∧ n.byHandle = some k ∧ n.sameTurn = true ∧
    n.message = true ∧ n.negative = false ∧ n.pending ≠ n.settled := by
  unfold authenticated at ok
  split at ok
  · contradiction
  · rename_i w eq
    split at ok
    · rename_i h
      rcases h with ⟨hh, ht, hm, hn⟩
      cases hp : n.pending <;> cases hs : n.settled <;>
        simp [admittedKey, hp, hs] at ok <;> simp [eq, hh, ht, hm, hn, hp, hs, ok]
    · contradiction

-- Only the projected local acknowledgment is mutable in this trace.
-- The effect counter counts additional sends or business mutations.
structure Ledger where
  attempt : Origin
  outcome : Option Nat
  recorded : Option Receipt
  effects : Nat
  deriving Repr, DecidableEq

inductive Action
  | restart
  | observe (s : Sample)
  | hold

def step (l : Ledger) : Action → Ledger
  | .restart | .hold => l
  | .observe s =>
    if l.recorded.isSome then l else { l with recorded := result l.attempt s }

def drive (l : Ledger) (events : List Action) := events.foldl step l

theorem conservation (l : Ledger) (events : List Action) :
    (drive l events).attempt = l.attempt ∧ (drive l events).outcome = l.outcome ∧
    (drive l events).effects = l.effects := by
  induction events generalizing l with
  | nil => simp [drive]
  | cons e es ih =>
    change (drive (step l e) es).attempt = _ ∧ (drive (step l e) es).outcome = _ ∧
      (drive (step l e) es).effects = _
    obtain ⟨h₁,h₂,h₃⟩ := ih (step l e)
    rw [h₁,h₂,h₃]
    cases e <;> simp [step]
    split <;> simp

theorem idempotent (l : Ledger) (r : Receipt) (done : l.recorded = some r) (es : List Action) :
    drive l es = l := by
  induction es with
  | nil => rfl
  | cons e es ih =>
    have unchanged : step l e = l := by cases e <;> simp [step, done]
    change drive (step l e) es = l
    rw [unchanged, ih]

def countWrites (l : Ledger) : List Action → Nat
  | [] => 0
  | e :: es =>
    (if (step l e).recorded ≠ l.recorded then 1 else 0) + countWrites (step l e) es

theorem atMostOnce (l : Ledger) (es : List Action) :
    countWrites l es + l.recorded.toList.length = (drive l es).recorded.toList.length := by
  induction es generalizing l with
  | nil => simp [countWrites, drive]
  | cons e es ih =>
    rw [countWrites]
    change _ = (drive (step l e) es).recorded.toList.length
    rw [← ih (step l e)]
    suffices h : (if (step l e).recorded ≠ l.recorded then 1 else 0) +
        l.recorded.toList.length = (step l e).recorded.toList.length by omega
    cases e with
    | restart | hold => simp [step]
    | observe s =>
      cases x : l.recorded <;> cases y : result l.attempt s <;> simp [step, x, y]

-- Conditional progress. Finite outages and restarts need no bound.
-- A complete set of observations must eventually fit in one ordinary pass.
theorem eventual (l : Ledger) (before after : List Action) (r : Receipt) (agent : Nat)
    (key : accepts l.attempt r = true) :
    (drive l (before ++ .restart :: .observe (valid l.attempt r agent) :: after)).recorded =
      some r ∨ (drive l before).recorded.isSome = true := by
  have same := (conservation l before).1
  cases issued : (drive l before).recorded with
  | some ok => right; simp
  | none =>
    left
    rw [show drive l (before ++ .restart :: .observe (valid l.attempt r agent) :: after) =
        drive (step (drive l before) (.observe (valid l.attempt r agent))) after by
          simp [drive, List.foldl_append, step]]
    have h : (step (drive l before) (.observe (valid l.attempt r agent))).recorded = some r := by
      simp [step, same, issued, settledRecovers _ _ agent key]
    rw [idempotent _ _ h, h]

-- Rank counts *ready* candidates ahead of a stable eligible entry in
-- an ordered finite rotation. New arrivals join the tail. Selected
-- failures rejoin behind the waiting entry. Backoff is not admission.
def advance (rank budget : Nat) := rank - budget

theorem noHeadBlock (rank budget : Nat) (room : 0 < budget) (waiting : budget ≤ rank) :
    advance rank budget < rank := by
  unfold advance
  omega

def remaining (rank budget : Nat) : Nat → Nat
  | 0 => rank
  | n + 1 => advance (remaining rank budget n) budget

theorem boundedSelection (rank budget : Nat) (room : 0 < budget) :
    remaining rank budget rank < budget := by
  suffices h : ∀ n, remaining rank budget n ≤ rank - n by
    have := h rank
    omega
  intro n
  induction n with
  | zero => simp [remaining]
  | succ n ih =>
    simp only [remaining, advance]
    omega

-- Executable oracle. The booleans stand for evidence checked by the
-- actual parser, Router index, consumer and compare-and-swap at their seams.
def sample (n : Nat) : Native :=
  let k : Wake := ⟨1, 2, 0⟩
  let other : Wake := ⟨1, 2, 1⟩
  ⟨if n.testBit 0 then none else some k,
   if n.testBit 1 then none else if n.testBit 2 then some other else some k,
   !n.testBit 3, n.testBit 4, n.testBit 5, !n.testBit 6, n.testBit 7⟩

def oracle : String :=
  String.mk ((List.range 256).map fun i =>
    if admittedKey ⟨1, 2, 0⟩ (authenticated (sample i)) then '1' else '0')

-- A replay segment is scoped to one exact attempt. An anchor is the
-- eligible ended/stale verdict or a validated settlement sample at the
-- dispatch version. A later read never grants a new attempt. On closure
-- or identity change discard the entire prefix, including its anchor.
inductive Observation
  | eligible (a : Origin) (rev : Nat)
  | recheck
  | boundary
  deriving DecidableEq

def anchor (p : Option (Origin × Nat)) : Observation → Option (Origin × Nat)
  | .eligible a rev => some (a, rev)
  | .recheck => p
  | .boundary => none

theorem retains (p : Option (Origin × Nat)) (n : Nat) :
    (List.replicate n Observation.recheck).foldl anchor p = p := by
  induction n with
  | zero => simp
  | succ n h => simp [List.replicate_succ, anchor, h]

theorem fromPrefix (p : Option (Origin × Nat)) (es : List Observation) (a : Origin) (r : Nat)
    (ok : es.foldl anchor p = some (a,r)) : p = some (a,r) ∨ Observation.eligible a r ∈ es := by
  induction es generalizing p with
  | nil => simp_all
  | cons e es ih =>
    rw [List.foldl_cons] at ok
    rcases ih _ ok with h|h
    · cases e <;> simp_all [anchor]
    · exact .inr (List.mem_cons_of_mem _ h)

theorem boundaryClears (es : List Observation) (p q : Option (Origin × Nat)) :
    (Observation.boundary :: es).foldl anchor p = (Observation.boundary :: es).foldl anchor q := by
  simp [anchor]

theorem eligibleSurvives (a : Origin) (r n : Nat) (p : Option (Origin × Nat)) :
    (Observation.eligible a r :: List.replicate n Observation.recheck).foldl anchor p = some (a,r) := by
  simp [retains, anchor]

-- A process that saw the opening version for this exact live attempt
-- may observe again. An older read cannot restore the first-command path.
-- Forgetting this local veto on a fresh boot still requires a fresh read.
def retain (held : Bool) (opening : Bool) : Bool := held || opening

def firstPath (held current : Bool) := current && !held

theorem noFallback (prefixSeen : Bool) (xs : List Bool) (current : Bool) :
    firstPath ((true :: xs).foldl retain prefixSeen) current = false := by
  have keep : ∀ ys : List Bool, ys.foldl retain true = true := by
    intro ys
    induction ys with
    | nil => rfl
    | cons x ys ih => simpa [retain] using ih
  rw [List.foldl_cons]
  have e : retain prefixSeen true = true := by simp [retain]
  rw [e, keep]
  simp [firstPath]

theorem originalFirst (canIssue : Bool) : firstPath (retain false false) canIssue = canIssue := by
  cases canIssue <;> rfl

-- Direct admission returned to the issuer is its own evidence. Any
-- reuse (including after a delivery anomaly) consumes the native proof.
def reused (direct : Bool) (n : Native) (k : Wake) :=
  direct || admittedKey k (authenticated n)

theorem noLabel (n : Native) (k : Wake) (h : reused false n k = true) :
    n.message = true ∧ n.negative = false := by
  have a : admittedKey k (authenticated n) = true := by simpa [reused] using h
  have b := nativeProof n k a
  exact ⟨b.2.2.2.1, b.2.2.2.2.1⟩

end WorkflowRestart
