import Std
/-!
The WEC consumer reasons about a durable original review. A read-only
callback lacks the authority of the ordinary WEC consumer. A notice neither
removes the pending read nor changes the original effect or attempt.
-/
namespace WorkflowReview
set_option autoImplicit false

inductive Status | outside | ended | unreadable | uncertain
  deriving DecidableEq, Repr

inductive Duty | outside | verifyRetry | freshCase | check | notified
  deriving DecidableEq, Repr

def duty (s : Status) (resumed notified : Bool) : Duty :=
  match s with
  | .outside => .outside
  | .ended => if notified then .notified else if resumed then .freshCase else .verifyRetry
  | .unreadable | .uncertain => if notified then .notified else .check

-- This is candidate selection, never a permit. SRE/Router admission
-- and case authorization have separate, stronger conditions.
theorem noAutomatic (s : Status) (r w : Bool) (ok : duty s r w = .verifyRetry) :
    s = .ended ∧ r = false ∧ w = false := by
  cases s <;> cases r <;> cases w <;> simp_all [duty]

theorem renewed (w : Bool) :
    duty .ended true w = (if w then .notified else .freshCase) := by
  cases w <;> rfl

structure Evidence where
  status : Status
  generation : Nat
  cap : Nat
  notified : Bool
  periodicConsumer : Bool
  identity : Bool
  originalVersion : Nat
  sampleVersion : Nat
  current : Bool
  actor : Bool
  due : Bool
  unlocked : Bool
  sameRevision : Bool
  deriving Repr

def eligible (e : Evidence) : Bool :=
  e.status == .unreadable && !e.notified && e.identity &&
  e.current && 0 < e.originalVersion && e.originalVersion == e.sampleVersion

def offer (e : Evidence) : Bool :=
  e.periodicConsumer && eligible e && 0 < e.cap && e.generation == e.cap &&
  e.actor && e.due && e.unlocked && e.sameRevision

theorem capRequired (e : Evidence) (h : offer e) :
    e.status = .unreadable ∧ 0 < e.cap ∧ e.generation = e.cap ∧
    e.originalVersion = e.sampleVersion ∧ e.originalVersion > 0 ∧ e.notified = false := by
  simp [offer, eligible] at h
  simp_all <;> omega

theorem noReadAuthority (e : Evidence) :
    offer {e with periodicConsumer := false} = false := by
  simp [offer]

theorem fenced (e : Evidence) (h : offer e) :
    e.current ∧ e.identity ∧ e.actor ∧ e.due ∧ e.unlocked ∧ e.sameRevision := by
  simp [offer, eligible] at h
  simp_all

theorem unknownPreserved (e : Evidence) (r : Bool) (h : offer e) :
    duty e.status r e.notified = .check ∧ duty e.status r true = .notified := by
  obtain ⟨s,_,_,_,_,n⟩ := capRequired e h
  simp [duty,s,n]

-- A wrong predecessor can agree on the visit and generation alone.
-- A contradictory final version, veto, or authorization blocks the offer.
theorem cutoff (e : Evidence) (higher : e.generation < e.cap) : offer e = false := by
  simp [offer, Nat.ne_of_lt higher]

theorem changed (e : Evidence) (diff : e.originalVersion ≠ e.sampleVersion) :
    offer e = false := by simp [offer, eligible, diff]

-- Each ordinary consumer visits a durable read revision at most once
-- in a continuous epoch. Replaying a revision after restart concerns
-- the same assistance command. The count below is of *recorded*
-- confirmations, not attempted requests across process crashes.
structure State where
  revision : Nat
  asked : Bool
  flight : Nat
  verdict : Status
  deriving DecidableEq, Repr

structure Probe where
  expected : Nat
  facts : Evidence
  admitted : Bool

def accepts (s : State) (x : Probe) : Bool :=
  x.expected == s.revision && x.facts.generation == s.flight &&
  x.facts.status == s.verdict && offer {x.facts with notified := s.asked}

def next (s : State) (x : Probe) : State :=
  if x.expected = s.revision then
    {s with
      revision := s.revision + 1
      asked := s.asked || (accepts s x && x.admitted)}
  else s

theorem noAttemptChange (s : State) (x : Probe) :
    (next s x).flight = s.flight ∧ (next s x).verdict = s.verdict := by
  unfold next
  split <;> simp

theorem lostConfirmation (s : State) (x : Probe) (h : x.admitted = false) :
    (next s x).asked = s.asked := by
  unfold next
  split <;> simp [h]

theorem noDuplicate (s : State) (x y : Probe) (same : y.expected = x.expected)
    (first : accepts s x) : accepts (next s x) y = false := by
  have eq : x.expected = s.revision := by
    simp [accepts] at first
    exact first.1.1.1
  simp [accepts, next, same, eq]

theorem notificationCap (s : State) (x : Probe) (l : List Probe) (h : s.asked = true) :
    accepts (l.foldl next s) x = false := by
  induction l generalizing s with
  | nil => simp [accepts,offer,eligible,h]
  | cons y tail ih =>
    rw [List.foldl_cons]
    apply ih
    unfold next
    split <;> simp [h]

def healthy (n k : Nat) : Probe :=
  ⟨n, ⟨.unreadable,k,k,false,true,true,5,5,true,true,true,true,true⟩,true⟩

def wait (k n : Nat) := State.mk n false k .unreadable

theorem clockIsInsufficient (n k : Nat) :
    next (wait k n) {healthy n k with facts := {(healthy n k).facts with current := false}} =
      wait k (n+1) := by
  simp [wait,next,accepts,healthy,offer,eligible]

theorem reachable (n k : Nat) (valid : k > 0) :
    accepts (wait k n) (healthy n k) = true ∧
    next (wait k n) (healthy n k) = ⟨n+1,true,k,.unreadable⟩ := by
  simp [wait,next,accepts,healthy,offer,eligible,valid]

end WorkflowReview

-- Interchange with the native fixture. A set bit indicates a defect.
-- Independent JS inputs mutate the actual attempt, admission and receipt.
namespace WorkflowReview

def bit (mask n : Nat) := !mask.testBit n

def vector (n : Nat) : Evidence where
  status := if bit n 0 then .unreadable else .uncertain
  generation := if bit n 1 then 3 else 2
  cap := 3
  notified := !bit n 2
  periodicConsumer := bit n 3
  identity := bit n 4
  originalVersion := if bit n 5 then 5 else 0
  sampleVersion := if bit n 6 then 5 else 7
  current := bit n 7
  actor := bit n 8
  due := bit n 9
  unlocked := bit n 10
  sameRevision := bit n 11

def outcomes : String :=
  String.mk ((List.range 4096).map fun m => if offer (vector m) then '1' else '0')

def label : Duty → String
  | .outside => "outside"
  | .verifyRetry => "verifyRetry"
  | .freshCase => "freshCase"
  | .check => "check"
  | .notified => "notified"

def decisions : List String :=
  ([.outside, .ended, .unreadable, .uncertain] : List Status).flatMap fun s =>
    [false, true].flatMap fun r => [false, true].map fun n => label (duty s r n)

end WorkflowReview

-- The revision cursor is in one WEC consumer, not in the read-only
-- callback or the durable service. The latter deduplicates by command.
-- Replaying a command can return a receipt after the case was resolved.
-- A caller still needs fresh evidence. Replays never mint a second case.
namespace WorkflowReview

structure Command where
  client : Nat
  instanceId : Nat
  visit : Nat
  intent : Nat
  generation : Nat
  deriving DecidableEq

structure Request where
  command : Command
  attempt : Nat
  consumerEpoch : Nat
  readRevision : Nat

inductive Result | newCase | retained | rejected
  deriving DecidableEq

structure Service where
  receipt : Option Nat
  opens : Nat
  queued : Nat
  deriving DecidableEq

-- Projection of successful unmanaged opens for one immutable command
-- slot. It omits unrelated receipts and has no authority over managed
-- routes. Scope is fixed by the authenticated client,
-- principal and canonical activation. A conflicting body cannot replace
-- the first receipt. Queue count means durable insertion, not delivery.
def submit (s : Service) (x : Request) (current free : Bool) : Result × Service :=
  match s.receipt with
  | some id => (if x.attempt = id then .retained else .rejected, s)
  | none =>
    if current && free then
      (.newCase, ⟨some x.attempt, s.opens + 1, s.queued + 1⟩)
    else (.rejected, s)

def restart (r : Request) (rev : Nat) : Request :=
  {r with consumerEpoch := r.consumerEpoch + 1, readRevision := rev}

theorem restartKey (r : Request) (rev : Nat) :
    (restart r rev).command = r.command ∧ (restart r rev).attempt = r.attempt := by
  simp [restart]

theorem durable (s : Service) (r : Request) (c f : Bool)
    (ok : (submit s r c f).1 = .newCase) :
    let u := (submit s r c f).2
    u.receipt = some r.attempt ∧ u.opens = s.opens + 1 ∧ u.queued = s.queued + 1 := by
  cases a : s.receipt <;> cases c <;> cases f <;> simp [submit,a] at * <;> split at ok <;> cases ok

theorem afterLoss (s : Service) (r : Request) (c f c' f' : Bool) (rev : Nat)
    (ok : (submit s r c f).1 = .newCase) :
    let u := (submit s r c f).2
    submit u (restart r rev) c' f' = (.retained, u) := by
  have h := (durable s r c f ok).1
  dsimp only
  generalize hu : (submit s r c f).2 = u at *
  simp [submit, h, restart]

theorem bodyConflict (s : Service) (x : Request) (c f : Bool) (id : Nat)
    (held : s.receipt = some id) (other : x.attempt ≠ id) :
    submit s x c f = (.rejected, s) := by
  simp [submit, held, other]

theorem roomRequired (s : Service) (r : Request) (current : Bool) :
    (submit s r current false).1 ≠ .newCase := by
  cases a : s.receipt <;> simp [submit,a] <;> split <;> simp

end WorkflowReview

namespace WorkflowReview

-- WEC may log its side of a handoff only with positive admission of
-- this exact stable wake. Service history can change during either I/O.
structure Confirmation where
  original : Nat
  returned : Nat
  sampled : Nat
  issued : Bool
  bound : Bool
  sameReview : Bool
  admitted : Bool
  deriving Repr

def wakeable (c : Confirmation) : Bool :=
  c.original > 0 && c.issued && c.bound && c.sameReview &&
    c.returned == c.original + 1 && c.sampled == c.returned

def confirmed (c : Confirmation) : Bool := wakeable c && c.admitted

theorem proofOfAdmission (c : Confirmation) (ok : confirmed c) :
    c.issued ∧ c.bound ∧ c.sameReview ∧ c.admitted ∧
    c.returned = c.original + 1 ∧ c.sampled = c.returned := by
  simp [confirmed,wakeable] at ok
  simp_all

theorem admissionIsSeparate (c : Confirmation) (ok : wakeable c) :
    confirmed {c with admitted := false} = false ∧
    confirmed {c with admitted := true} = true := by
  simp [confirmed,wakeable] at *
  exact ok

theorem validResponse (n : Nat) (h : n > 0) :
    confirmed ⟨n,n+1,n+1,true,true,true,true⟩ = true := by
  simp [confirmed,wakeable,h]

end WorkflowReview

-- All three exhaustion sources pass the same service boundary. In
-- particular an old success after an intervening resolution is not
-- evidence for a second wake, even under the original command key.
namespace WorkflowReview

inductive Source | ended | stale | readDebt
  deriving Repr, DecidableEq

structure Boundary where
  source : Source
  version : Nat
  atSend : Nat
  exactCap : Bool
  active : Bool
  receipt : Confirmation
  final : Nat
  deriving Repr

def canOpen (s : Boundary) :=
  0 < s.version && s.version == s.atSend && s.exactCap && s.active

def canWake (s : Boundary) :=
  canOpen s && s.receipt.original == s.version && wakeable s.receipt

def canRecord (s : Boundary) :=
  canWake s && s.receipt.admitted && s.final == s.receipt.returned

theorem authorized (s : Boundary) (ok : canRecord s) :
    s.atSend = s.version ∧ s.exactCap ∧ s.active ∧
    s.receipt.sampled = s.version + 1 ∧ s.final = s.receipt.sampled ∧
    s.receipt.admitted ∧ s.receipt.sameReview := by
  simp [canRecord, canWake, canOpen, wakeable] at ok
  simp_all

theorem oldReceipt (s : Boundary) (late : s.version + 1 < s.receipt.sampled) :
    canWake s = false := by
  apply Bool.eq_false_iff.mpr
  intro ok
  simp [canWake, wakeable] at ok
  omega

theorem oldActivation (s : Boundary) (diff : s.atSend ≠ s.version) :
    canOpen s = false := by simp [canOpen,Ne.symm diff]

theorem resolvedDuringWake (s : Boundary) (diff : s.final ≠ s.receipt.returned) :
    canRecord s = false := by simp [canRecord,diff]

theorem validSources (k : Source) (n : Nat) (h : n > 0) :
    canRecord ⟨k,n,n,true,true,⟨n,n+1,n+1,true,true,true,true⟩,n+1⟩ = true := by
  simp [canRecord,canWake,canOpen,wakeable,h]

end WorkflowReview

namespace WorkflowReview

inductive Trigger | ordinary | boot (periodic : Bool) | timer | observer
  deriving Repr, DecidableEq

-- Startup still reconciles. An event-only startup must not discover
-- work for this offer before a kick. Explicit WEC passes are separate.
def discovers (t : Trigger) (delegated : Bool) : Bool :=
  !delegated && match t with
    | .ordinary => true
    | .boot periodic => periodic
    | .timer | .observer => false

theorem triggerAuthority (t : Trigger) (delegated : Bool) (h : discovers t delegated) :
    delegated = false ∧ (t = .ordinary ∨ t = .boot true) := by
  cases t <;> simp [discovers] at * <;> simp_all

theorem kickRequired (d : Bool) :
    discovers (.boot false) d = false ∧ discovers .ordinary d = !d := by
  simp [discovers]

end WorkflowReview

namespace WorkflowReview

-- Resolving the Domain Owner can yield control. An earlier case read
-- cannot witness the later Router call. The final ledger comparison is
-- local and atomic. It cannot cancel an already submitted remote request.
structure Dispatch where
  service : Boundary
  ownerResolved : Bool
  afterLookup : Nat
  stillEligible : Bool
  expectedRevision : Option Nat
  lockedRevision : Option Nat
  deriving Repr

def mayRoute (d : Dispatch) :=
  canWake d.service && d.ownerResolved && d.stillEligible &&
  d.afterLookup == d.service.receipt.returned

def mayAppend (d : Dispatch) :=
  mayRoute d && canRecord d.service && d.expectedRevision == d.lockedRevision

theorem resolvedBeforeRouting (d : Dispatch) (ok : mayRoute d) :
    d.ownerResolved ∧ d.stillEligible ∧ d.afterLookup = d.service.version + 1 := by
  simp [mayRoute, canWake, wakeable] at ok
  simp_all

theorem lookupLost (d : Dispatch) (later : d.afterLookup ≠ d.service.receipt.returned) :
    mayRoute d = false := by simp [mayRoute, later]

theorem localWriteConflict (d : Dispatch) (lost : d.expectedRevision ≠ d.lockedRevision) :
    mayAppend d = false := by simp [mayAppend, lost]

theorem confirmedCuts (d : Dispatch) (ok : mayAppend d) :
    d.service.receipt.admitted ∧ d.service.final = d.afterLookup ∧
    d.lockedRevision = d.expectedRevision := by
  simp [mayAppend, mayRoute, canRecord] at ok
  simp_all

def live (source : Source) (n : Nat) (r : Option Nat) : Dispatch :=
  ⟨⟨source, n, n, true, true, ⟨n,n+1,n+1,true,true,true,true⟩, n+1⟩, true, n+1, true, r, r⟩

-- A post-lookup change prevents routing. A later change can only
-- prevent the local fact. All three sources have a positive control.
theorem deliveryCuts (k : Source) (n : Nat) (r : Option Nat) (h : n > 0) :
    let d := live k n r
    mayAppend d = true ∧
    (canWake d.service = true ∧ mayRoute {d with afterLookup := n+2} = false) ∧
    (mayRoute {d with service := {d.service with final := n+2}} = true ∧
     mayAppend {d with service := {d.service with final := n+2}} = false) := by
  simp [live, mayAppend, mayRoute, canRecord, canWake, canOpen, wakeable, h]

end WorkflowReview

namespace WorkflowReview

-- The policy read precedes the detail read and has its own identity
-- requirement. None at admission is distinct from a delivered attempt.
def policyRead (prior found : Option Nat) : Option Nat :=
  if prior.isSome && prior != found then none else found

theorem pinnedPolicy (a b : Nat) (found : Option Nat)
    (ok : policyRead (some a) found = some b) : found = some a ∧ a = b := by
  by_cases h : some a = found
  · subst found
    simp [policyRead] at *
    exact ok
  · simp [policyRead, h] at ok

theorem availablePolicy (a : Nat) :
    policyRead none (some a) = some a ∧ policyRead (some a) (some a) = some a ∧
    policyRead (some a) none = none := by simp [policyRead]

end WorkflowReview

namespace WorkflowReview

-- A historical lookup and collecting evidence for a prospective
-- admission have different subjects. The latter still needs its own
-- fresh approval and locked revalidation before any new attempt.
inductive Purpose | skip | historical | prospective deriving Repr, DecidableEq
inductive Claim
  | ineligible
  | existing
  | initial
  | resumeCandidate
  | stale (used ordinaryCap managedCap : Nat)
  deriving Repr

def purpose : Claim → Purpose
  | .ineligible => .skip
  | .existing => .historical
  | .initial | .resumeCandidate => .prospective
  | .stale n u m => if n ≥ max u m then .historical else .prospective

def reader (q : Claim) (delivered : Nat) (found : Option Nat) : Option Nat :=
  match purpose q with
  | .skip => none
  | .historical => policyRead (some delivered) found
  | .prospective => policyRead none found

theorem priorReader (q : Claim) (a b : Nat) (found : Option Nat)
    (h : purpose q ≠ .prospective) (ok : reader q a found = some b) :
    purpose q = .historical ∧ found = some a ∧ a = b := by
  cases e : purpose q with
  | skip => simp [reader, e] at ok
  | historical => exact ⟨rfl, pinnedPolicy a b found (by simpa [reader, e] using ok)⟩
  | prospective => exact False.elim (h e)

theorem exhaustedHistory (a b n u m : Nat) (old : a ≠ b) (full : u ≤ n) (managed : m ≤ n) :
    reader .existing a (some b) = none ∧
    reader (.stale n u m) a (some b) = none ∧
    reader .ineligible a (some a) = none := by
  have hi : max u m ≤ n := by omega
  simp [reader, purpose, policyRead, old, hi]

theorem prospectiveRead (a b n u m : Nat) (credit : n < u ∨ n < m) :
    reader .initial a (some b) = some b ∧
    reader .resumeCandidate a (some b) = some b ∧
    reader (.stale n u m) a (some b) = some b := by
  have lt : ¬ max u m ≤ n := by omega
  simp [reader, purpose, policyRead, lt]

end WorkflowReview
