import Std

/-!
CTR-WAE-006 on an ACTIVE original delivery. Ordinary poll and callback
classify issued Router evidence independently from the business probe.
The B4 submodel excludes missing baselines and pre-existing terminal verdicts.
One step records at most a local review. Only a separate WEC admission can
consume fresh Owner evidence. Time and actor binding are explicit premises.
The existing processing of moved visits, admission, external clocks, durable
I/O and cross-process exclusion are outside this projection.
-/
namespace LateSettlement

-- The envelope's identity is an injective rank for the bound handle and
-- immutable Router linkage. Inconsistent identities are foreignReceipt.
-- Outcome polarity uses true for a successful turn and false for a failed
-- turn. Both require an exact turn end. Neither proves a Workflow result.
inductive Termination where
  | absent | terminalIdle | childExit | other
  deriving DecidableEq

structure Receipt where
  identity : Nat
  direct : Option Bool
  late : Option Bool
  -- first component is true for the late settlement class
  result : Option (Bool × Bool)
  exactEnd : Option Bool
  stopped : Termination
  deriving DecidableEq

def validReceipt (r : Receipt) : Bool :=
  match r.direct, r.late with
  | some v, none =>
    decide (r.result = some (false, v)) && decide (r.exactEnd = some v) &&
    decide (r.stopped = .terminalIdle)
  | none, some v =>
    decide (r.result = some (true, v)) && decide (r.exactEnd = some v) &&
    decide (r.stopped = .terminalIdle ∨ r.stopped = .childExit)
  | _, _ => false

inductive Turn where
  | unresolved | foreignReceipt | fenced | terminationOnly
  | legacy (boundLegacyHandle : Nat)
  | snapshot (receipt : Receipt)
  deriving DecidableEq

def positive : Turn → Bool
  | .legacy _ => true
  | .snapshot r => validReceipt r
  | _ => false

def success : Receipt := ⟨1, some true, none, some (false, true), some true, .terminalIdle⟩
def failure : Receipt := ⟨1, some false, none, some (false, false), some false, .terminalIdle⟩

inductive Visit where
  | unavailable | unrelated | moved | stillCurrent
  deriving DecidableEq

-- For a purported settlement of an issued turn a process exit alone is
-- insufficient. An authoritative visit change still takes precedence.
inductive Judgment where
  | moved | unavailable | unknown | noSubmission
  deriving DecidableEq

def ordinary (a b : Turn) : Visit → Judgment
  | .moved => .moved
  | .stillCurrent =>
    if positive a && decide (a = b) then .noSubmission else .unknown
  | _ => .unavailable

structure Sample where
  deadline : Nat
  now : Nat
  freshSignal : Bool
  activeDelivery : Bool
  before : Turn
  target : Visit
  after : Turn
  readbackWon : Bool
  readRevision : Nat
  currentRevision : Nat
  verdictWon : Bool

def permitted (s : Sample) : Bool :=
  decide (s.deadline ≤ s.now) || s.freshSignal

def ended (s : Sample) : Bool :=
  permitted s && s.activeDelivery && positive s.before &&
  decide (s.target = .stillCurrent) && s.readbackWon &&
  decide (s.after = s.before) && decide (s.currentRevision = s.readRevision) && s.verdictWon

-- A historical writer could label mere termination as no submission.
-- Replay of stale_superseded replaces the judgment but retains the
-- reconciled event's presence. Time is deliberately not proof of outcome.
inductive Label | active | noSubmission | stale deriving DecidableEq

structure Projection where
  label : Label
  reconciledAt : Option Nat

def oldReview (atMs : Nat) : Projection := ⟨.noSubmission, some atMs⟩
def supersede (s : Projection) : Projection := { s with label := .stale }

def fastSource (s : Projection) : Bool :=
  decide (s.label = .noSubmission) || (decide (s.label = .stale) && s.reconciledAt.isSome)

def keepContinuation (s : Projection) (turn : Turn) (otherGates : Bool) : Bool :=
  otherGates && (!fastSource s || positive turn)

-- Reconstruct the relevant WAL prefix, including a crash after the old
-- writer already appended stale_superseded. Never rewrite its verdict.
def replayReview (atMs : Nat) (alreadyStale : Bool) : Projection :=
  if alreadyStale then supersede (oldReview atMs) else oldReview atMs

theorem exact (s : Sample) : ended s = true ↔
    (s.deadline ≤ s.now ∨ s.freshSignal = true) ∧ s.activeDelivery = true ∧
    positive s.before = true ∧ s.target = .stillCurrent ∧ s.readbackWon = true ∧
    s.after = s.before ∧ s.currentRevision = s.readRevision ∧ s.verdictWon = true := by
  simp [ended, permitted, and_assoc]

theorem ordinaryExact (a b : Turn) (v : Visit) :
    ordinary a b v = .noSubmission ↔
    v = .stillCurrent ∧ positive a = true ∧ a = b := by
  cases v <;> simp [ordinary]

theorem exitNotResult (b : Turn) :
    ordinary .terminationOnly b .stillCurrent = .unknown ∧
    ordinary .terminationOnly b .moved = .moved := by
  simp [ordinary, positive]

theorem positiveRequiresExactEnd (r : Receipt) (ok : validReceipt r = true) :
    (∃ v, r.exactEnd = some v ∧
      ((r.direct = some v ∧ r.late = none ∧ r.result = some (false, v) ∧
        r.stopped = .terminalIdle) ∨
       (r.late = some v ∧ r.direct = none ∧ r.result = some (true, v) ∧
        (r.stopped = .terminalIdle ∨ r.stopped = .childExit)))) := by
  cases hd : r.direct <;> cases hl : r.late <;>
    simp [validReceipt, hd, hl, and_assoc] at ok
  · exact ⟨_, ok.2.1, .inr ⟨rfl, rfl, ok.1, ok.2.2⟩⟩
  · exact ⟨_, ok.2.1, .inl ⟨rfl, rfl, ok.1, ok.2.2⟩⟩

theorem changedReceiptRefused (s : Sample) (diff : s.after ≠ s.before) :
    ended s = false := by
  simp [ended, diff]

theorem downgradeRefused (s : Sample) (r : Receipt) (h : Nat) :
    ended { s with before := .snapshot r, after := .legacy h } = false := by
  simp [ended]

theorem respectsDelay (s : Sample) (early : s.now < s.deadline)
    (noSignal : s.freshSignal = false) : ended s = false := by
  simp [ended, permitted, Nat.not_le_of_lt early, noSignal]

theorem cannotSettleOnVersion (s : Sample) (unconfirmed : positive s.before = false) :
    ended s = false := by
  simp [ended, unconfirmed]

theorem lateReceipt (s : Sample) (due : s.deadline ≤ s.now)
    (live : s.activeDelivery = true) (turn : positive s.before = true)
    (current : s.target = .stillCurrent) (won : s.readbackWon = true)
    (verified : s.after = s.before) (fresh : s.currentRevision = s.readRevision)
    (same : s.verdictWon = true) :
    ended s = true := by
  exact (exact s).mpr ⟨.inl due, live, turn, current, won, verified, fresh, same⟩

theorem newerObservationWins (s : Sample) (advanced : s.readRevision < s.currentRevision) :
    ended s = false := by
  simp [ended, Nat.ne_of_gt advanced]

/-- Committing the read does not remove the pending version responsibility.
    A crash in the gap leaves a deadline and a newer revision in the WAL. -/
structure Debt where
  revision : Nat
  due : Nat

def checked (revision now delay cap : Nat) : Debt :=
  ⟨revision + 1, now + min delay cap⟩

def selectable (d : Debt) (now : Nat) : Bool := decide (d.due ≤ now)

theorem restartAfterRead (revision now delay cap : Nat)
    (positive : 0 < delay) (finite : 0 < cap) :
    let d := checked revision now delay cap
    d.revision = revision + 1 ∧ selectable d now = false ∧ selectable d (now + cap) = true := by
  simp [checked, selectable]
  omega

/-- The old readback-only transition left ACTIVE unchanged on every current
    visit. Revisiting the same due state arbitrarily often cannot fix it. -/
def priorStep (live : Bool) (s : Sample) : Bool :=
  live && !(permitted s && s.readbackWon && decide (s.target = .moved))

def nextStep (live : Bool) (s : Sample) : Bool :=
  priorStep live s && !ended s

theorem reviewDoesNotReopen (s : Sample) : nextStep false s = false := by
  simp [nextStep, priorStep]

def delayed : Sample :=
  ⟨2010, 2100, false, true, .snapshot success, .stillCurrent, .snapshot success, true, 2, 2, true⟩

theorem priorStuck (n : Nat) :
    (List.replicate n delayed).foldl priorStep true = true ∧
    nextStep true delayed = false ∧ ended delayed = true := by
  constructor
  · induction n with
    | zero => decide
    | succ n ih =>
      rw [List.replicate_succ, List.foldl_cons]
      exact ih
  · decide

theorem oldReviewNeedsOutcome (atMs : Nat) (alreadyStale other : Bool) (turn : Turn) :
    keepContinuation (replayReview atMs alreadyStale) turn other = true ↔
    other = true ∧ positive turn = true := by
  cases alreadyStale <;> simp [keepContinuation, replayReview, oldReview, supersede, fastSource]

theorem noReplayOnExit (atMs : Nat) (alreadyStale other : Bool) :
    keepContinuation (replayReview atMs alreadyStale) .terminationOnly other = false := by
  cases alreadyStale <;> simp [keepContinuation, replayReview, oldReview, supersede, fastSource, positive]

theorem independentStale (turn : Turn) (other : Bool) :
    keepContinuation (supersede ⟨.active, none⟩) turn other = other := by
  simp [keepContinuation, fastSource, supersede]

theorem otherVetoStands (s : Projection) (turn : Turn) :
    keepContinuation s turn false = false := by simp [keepContinuation]

end LateSettlement
