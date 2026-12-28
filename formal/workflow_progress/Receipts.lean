-- WEC1-004/005, SRE-002 and PPR V2. A delivered run has a receipt even
-- when its single in-lock observation is missing. A late read cannot
-- substitute for that observation. This model begins at Router admission.
namespace WorkflowReceipts

inductive Path where | ordinary | manualRecovery | autoRecovery | resumed
  deriving DecidableEq

structure Sample where
  succeeded : Bool
  liveActivation : Bool
  version : Nat

def eligible (s : Sample) : Prop :=
  s.succeeded = true ∧ s.liveActivation = true ∧ 0 < s.version ∧ s.version ≤ 9007199254740991
instance (s : Sample) : Decidable (eligible s) := by unfold eligible; infer_instance

structure Delivery where
  request : Nat
  before : Option Nat
  baseline : Option Nat
  observed : Option Nat

def sample (s : Sample) : Option Nat :=
  if eligible s then some s.version else none

def ack (path : Path) (request : Nat) (before : Option Nat) (s : Sample) : Delivery :=
  let atSend := match path with
    | .ordinary | .resumed => sample s
    | .manualRecovery | .autoRecovery => sample s
  ⟨request, before, atSend, none⟩

def check (d : Delivery) (now : Nat) := { d with observed := some now }

def sameVersion (d : Delivery) (v : Nat) : Prop :=
  d.baseline = some v ∧ (d.before = none ∨ d.before = some v) ∧ d.observed = some v

theorem allRoutes (p : Path) (i v : Nat) (b : Option Nat) (s : Sample) :
    (ack p i b s).baseline = some v ↔
      (s.succeeded = true ∧ s.liveActivation = true ∧ 0 < s.version ∧ s.version ≤ 9007199254740991) ∧ s.version = v := by
  cases p <;> by_cases h : eligible s <;> simp only [ack, sample, h, ↓reduceIte] <;>
    unfold eligible at h <;> simp only [h] <;> simp

theorem retained (p : Path) (i n : Nat) (b : Option Nat) (s : Sample) (h : ¬ eligible s) :
    (check (ack p i b s) n).request = i ∧ ¬ sameVersion (check (ack p i b s) n) n := by
  cases p <;> simp [check, ack, sameVersion, sample, h]

theorem versionConflict (p : Path) (i b n : Nat) (s : Sample) (h : b ≠ s.version) :
    ¬ sameVersion (check (ack p i (some b) s) n) n := by
  cases p <;> by_cases e : eligible s <;> simp [sameVersion, check, ack, sample, e] <;> omega

theorem usable (p : Path) (i : Nat) (s : Sample) (h : eligible s) :
    sameVersion (check (ack p i (some s.version) s) s.version) s.version := by
  cases p <;> simp [sameVersion, check, ack, sample, h]

-- The pending receipt can only confirm that case in the live issuer.
-- Version v+1 alone never authenticates it. Persistence on process loss
-- belongs to the service outbox. No ledger fact precedes Router admission.
structure Case where
  attempt : Nat
  caseId : Nat
  owner : Nat
  version : Nat
  deriving DecidableEq

inductive Phase where
  | initial (attempt baseline : Nat)
  | pending (receipt : Case)
  | confirmed (receipt : Case)
  deriving DecidableEq

def accept (i b : Nat) (r : Case) (issued : Bool) : Phase :=
  if issued && r.attempt == i && r.version == b + 1 then .pending r else .initial i b

structure Evidence where
  detail : Option Case    -- original actor, live case and supporting payload
  current : Bool         -- assignment, version, budget and local revision
  sameTarget : Bool
  router : Option Case   -- exact target, key, session, admitted or already pending
  finalCheck : Bool

inductive Action where | defer | issue | notify (r : Case)
  deriving DecidableEq

def action (p : Phase) (e : Evidence) : Action :=
  match p with
  | .initial .. => .issue
  | .confirmed _ => .defer
  | .pending r =>
    if e.current && e.sameTarget && e.detail == some r then .notify r else .defer

def finish (p : Phase) (e : Evidence) : Phase :=
  match action p e with
  | .notify r => if e.router == some r && e.finalCheck then .confirmed r else p
  | _ => p

theorem binds (i b : Nat) (r : Case) (issued : Bool) :
    accept i b r issued = .pending r ↔ issued = true ∧ r.attempt = i ∧ r.version = b + 1 := by
  simp [accept, and_assoc]

theorem nonIssuing (r : Case) (e : Evidence) :
    action (.pending r) e ≠ .issue := by
  simp only [action]
  split <;> simp

theorem confirmIff (r : Case) (e : Evidence) :
    finish (.pending r) e = .confirmed r ↔
      e.current = true ∧ e.sameTarget = true ∧ e.detail = some r ∧
      e.router = some r ∧ e.finalCheck = true := by
  by_cases h : (e.current = true ∧ e.sameTarget = true) ∧ e.detail = some r
  · obtain ⟨⟨a, b⟩, c⟩ := h
    simp [finish, action, a, b, c]
  · simp [finish, action, h, ← and_assoc]

theorem retrySame (r : Case) (e : Evidence) (miss : e.router = none) :
    finish (.pending r) e = .pending r := by
  simp [finish, action, miss]
  split <;> rfl

def good (r : Case) : Evidence := ⟨some r, true, true, some r, true⟩

theorem laterPass (r : Case) (e : Evidence) (miss : e.router = none) :
    finish (finish (.pending r) e) (good r) = .confirmed r := by
  rw [retrySame r e miss, confirmIff]
  simp [good]

theorem noRedelivery (r : Case) (e : Evidence) :
    action (.confirmed r) e = .defer ∧ finish (.confirmed r) e = .confirmed r := by
  simp [finish, action]

-- A malformed read must still persist the next check. Under oldest-due
-- ordering and a successful WAL append, any already due sibling precedes
-- the failed item on the next selection, even after replay.
def later (s : Sample) (now delay : Nat) : Option Nat × Nat :=
  match sample s with
  | some n => (some n, now + delay)
  | none => (none, now + delay * 2)

theorem malformed (s : Sample) (now delay : Nat) (h : s.version > 9007199254740991) :
    (later s now delay).1 = none := by
  have e : ¬eligible s := by unfold eligible; omega
  simp [later, sample, e]

theorem yieldTurn (s : Sample) (now delay sibling : Nat) (pos : 0 < delay) (due : sibling ≤ now) :
    sibling < (later s now delay).2 := by
  unfold later
  split <;> simp <;> omega

-- Only the Owner-specific projection can witness a pending case. Any
-- contrary closure, authority gap or conflicting binding blocks the lookup.
structure View where
  knownShape : Bool
  ownerProjection : Bool
  followupOwner : Option Nat
  authorityGap : Bool
  closure : Bool

def visible (r : Case) (v : View) : Bool :=
  v.knownShape && v.ownerProjection && !v.authorityGap && !v.closure &&
    (v.followupOwner == none || v.followupOwner == some r.owner)

theorem consistent (r : Case) (v : View) :
    visible r v = true ↔ v.knownShape = true ∧ v.ownerProjection = true ∧
      v.authorityGap = false ∧ v.closure = false ∧
      (v.followupOwner = none ∨ v.followupOwner = some r.owner) := by
  simp [visible, and_assoc]

-- A change of authority need not move the instance version. Sample the
-- same authenticated projection after the lookups and after admission.
structure Cuts where
  initial : View
  routed : View
  sealed : View

def allowRoute (r : Case) (e : Evidence) (c : Cuts) : Bool :=
  action (.pending r) e == .notify r && visible r c.initial && visible r c.routed

def sealReceipt (r : Case) (e : Evidence) (c : Cuts) : Bool :=
  allowRoute r e c && finish (.pending r) e == .confirmed r && visible r c.sealed

theorem withdrawn (r : Case) (e : Evidence) (c : Cuts) (h : c.routed.ownerProjection = false) :
    allowRoute r e c = false ∧ sealReceipt r e c = false := by
  simp [sealReceipt, allowRoute, visible, h]

theorem lostAfterAdmission (r : Case) (e : Evidence) (c : Cuts) (h : c.sealed.ownerProjection = false) :
    sealReceipt r e c = false := by
  simp [sealReceipt, visible, h]

theorem sameOwner (r : Case) (v : View) (h : visible r v = true) :
    sealReceipt r (good r) ⟨v,v,v⟩ = true := by
  simp [sealReceipt, allowRoute, action, finish, good, h]

-- Executable slice. The projection supplies visibility, terminal and
-- activation coordinates separately and challenges each with raw detail.
def versionSamples : List (Option Nat) :=
  [0, 1, 7, 9007199254740991, 9007199254740992].flatMap fun v =>
    (List.range 256).map fun mask =>
      let x : Sample := ⟨!mask.testBit 0, mask / 2 == 0, v⟩
      (ack .autoRecovery 1 (some 7) x).baseline

def routes : String :=
  let r : Case := ⟨3, 1, 4, 8⟩
  String.mk ((List.range 1024).map fun mask =>
    let matchRequest := mask / 4 == 0
    let e : Evidence := ⟨if matchRequest then some r else none, !mask.testBit 0,
      !mask.testBit 1, none, false⟩
    if action (.pending r) e == .notify r then '1' else '0')

end WorkflowReceipts
