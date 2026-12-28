/-
  CTR-PPR-001..003, CTR-WAE-013 E4..E6 and CTR-WEC1-008.
  One versioned pre-delivery attempt. The earlier resolution-only format
  has a separate dispatch requirement below. This is a necessary permission ceiling,
  not a new path for ordinary planned rows, stale rows or Owner grants.
  Trusted observations and the serialized WAL append are assumptions.
-/
namespace Reentry

inductive Kind | first | stale | owner deriving DecidableEq
inductive Mode | manual | automatic deriving DecidableEq
inductive Phase | resolutionFailed | targetChanged | ambiguous | started | terminal
  deriving DecidableEq

-- Distinct coordinates. A restart does not change attempt generation.
structure Key where
  workflow : Nat
  visit : Nat
  activation : Nat
  principal : Nat
  attempt : Nat
  generation : Nat
  deriving DecidableEq

structure Row where
  key : Key
  kind : Kind
  baseline : Option Nat
  phase : Phase

-- A fresh check binds the command, current target, effective policy and
-- correlation to the same scope. A local policy has no remote actor.
inductive Policy | unavailable | localRule | remote (actor : Nat)
  deriving DecidableEq
structure Check where
  live : Key
  request : Nat
  version : Nat
  active : Bool
  terminal : Bool
  actor : Nat
  resolved : Nat
  policy : Policy
  readerEpoch : Nat
  currentEpoch : Nat
  zeroProven : Bool
  quiescent : Bool
  authorized : Mode → Bool
  veto : Bool

-- zeroProven requires trusted writer coverage, no delivery/effect,
-- and a fresh exact negative correlation with no attributable linkage.
-- quiescent is additional, never a substitute for zeroProven.
def permit (r : Row) (m : Mode) (c : Check) : Bool :=
  decide (r.phase = .resolutionFailed ∧
    r.key = c.live ∧ c.request = r.key.attempt ∧
    r.baseline = some c.version ∧ c.active = true ∧ c.terminal = false ∧
    c.actor = c.resolved ∧ (c.policy = .localRule ∨ c.policy = .remote c.actor) ∧
    c.readerEpoch = c.currentEpoch ∧ c.zeroProven = true ∧
    c.quiescent = true ∧ c.authorized m = true ∧ c.veto = false)

theorem bound {r : Row} {m : Mode} {c : Check} (h : permit r m c = true) :
    c.live = r.key ∧ c.request = r.key.attempt ∧ r.baseline = some c.version ∧
    c.active = true ∧ c.terminal = false ∧ c.actor = c.resolved ∧
    (c.policy = .localRule ∨ c.policy = .remote c.resolved) ∧
    c.readerEpoch = c.currentEpoch ∧ c.quiescent = true := by
  simp only [permit, decide_eq_true_eq] at h
  obtain ⟨_,key,req,v,a,t,actor,p,e,_,q,_⟩ := h
  exact ⟨key.symm,req,v,a,t,actor,actor ▸ p,e,q⟩

theorem negativeOnly {r : Row} {m : Mode} {c : Check} (h : permit r m c = true) :
    c.veto = false ∧ c.authorized m = true ∧ c.zeroProven = true := by
  simp only [permit, decide_eq_true_eq] at h
  obtain ⟨_,_,_,_,_,_,_,_,_,z,_,auth,v⟩ := h
  exact ⟨v,auth,z⟩

inductive Event | restart | recover (mode : Mode) (facts : Check)

-- Count first delivery authorizations, even when the worker crashes
-- between the WAL and the send. A restart replays the durable phase.
def count (r : Row) : List Event → Nat
  | [] => 0
  | .restart :: rest => count r rest
  | .recover m c :: rest =>
      if permit r m c then 1 + count {r with phase := .started} rest
      else count r rest

theorem fenced (r : Row) (events : List Event) (h : r.phase ≠ .resolutionFailed) :
    count r events = 0 := by
  induction events with
  | nil => rfl
  | cons event _ ih => cases event <;> simp [count, permit, h, ih]

theorem atMostOnce (r : Row) (events : List Event) : count r events ≤ 1 := by
  induction events with
  | nil => exact Nat.zero_le _
  | cons event tail ih =>
    cases event with
    | restart => exact ih
    | recover m c =>
      rw [count]
      split
      · rw [fenced _ tail (by simp)]
        exact Nat.le_refl _
      · exact ih

-- A target refusal is durable for this ticket, even if current detail
-- later matches. Ambiguity, missing baseline in this format and unresolved effects
-- have no positive inference from disappearance, restart or observation.
theorem missing (r : Row) (m : Mode) (c : Check) (h : r.baseline = none) :
    permit r m c = false := by simp [permit, h]

def sample : Row := ⟨⟨1,2,3,4,5,1⟩,.first,some 7,.resolutionFailed⟩
def ready : Check :=
  ⟨sample.key,5,7,true,false,8,8,.remote 8,31,31,true,true,fun _ => true,false⟩

theorem positive :
    count sample [.restart, .recover .automatic ready, .restart, .recover .manual ready] = 1 ∧
    count sample [.recover .manual ready] = 1 := by decide

-- Project the 3 x 2 x 2 drift cases and one veto with restored version. Test veto
-- independently as well: in the matrix it co-occurs with target drift.
def targetRow (k : Kind) : Row :=
  { sample with
    phase := .targetChanged
    kind := k
    baseline := some (if k = .owner then 12 else 7)
    key := {sample.key with generation := if k = .first then 1 else 2} }

theorem matrix (k : Kind) (m : Mode) (c : Check) :
    count (targetRow k) [.restart, .recover m c] = 0 :=
  fenced _ _ (by simp [targetRow])

theorem observer : permit sample .automatic {ready with veto := true} = false ∧
    permit sample .manual {ready with authorized := fun _ => false} = false := by decide

-- Project *all* pre-admission blocked facts for one attempt. Replaying a
-- suffix of ordinary resolution failures must never erase the conflict.
inductive Block | identity | admissionConflict | recoveryConflict
def replay : Bool → List Block → Bool
  | seen, [] => seen
  | seen, .identity :: xs => replay seen xs
  | _, _ :: xs => replay true xs

theorem sticky (xs : List Block) : replay true xs = true := by
  induction xs with
  | nil => rfl
  | cons x _ ih => cases x <;> exact ih

theorem acrossBlocks (r : Row) (xs : List Block) (events : List Event)
    (b : Block) (h : b ≠ .identity) :
    count {r with phase := if replay false (b :: xs) then .targetChanged
                           else .resolutionFailed} events = 0 := by
  apply fenced
  cases b <;> simp_all [replay, sticky]

-- Final resolution runs after authorization. A concurrent veto may deny
-- delivery but does not invalidate an observed identity contradiction.
inductive Final | block | retain | send deriving DecidableEq
def afterResolve (observed selected : Nat) (veto : Bool) : Final :=
  if observed ≠ selected then .block else if veto then .retain else .send

theorem collision (x y : Nat) (veto : Bool) (h : x ≠ y) :
    afterResolve x y veto = .block := by simp [afterResolve, h]

theorem sendsOnly (x y : Nat) (veto : Bool) :
    afterResolve x y veto = .send ↔ x = y ∧ veto = false := by
  by_cases h : x = y <;> cases veto <;> simp [afterResolve, h]

-- The Owner permit is already spent. Validate the deterministic request
-- again, not just an arbitrary stored identifier. A recorded dependency
-- hold can only veto a change. Fresh resolution and all ordinary WEC
-- checks are still required; no earlier actor is an authorization.
def continuous (derived recorded : Nat) (held : Option Nat)
    (observed finalActor : Nat) (fresh : Bool) : Bool :=
  decide (derived = recorded ∧ (held = none ∨ held = some observed) ∧
    observed = finalActor ∧ fresh = true)

theorem continuity (d r : Nat) (h : Option Nat) (x y : Nat) (fresh : Bool) :
    continuous d r h x y fresh = true ↔
    d = r ∧ (h = none ∨ h = some y) ∧ x = y ∧ fresh = true := by
  by_cases e : x = y <;> simp [continuous, e]

theorem heldAcrossRestart (d r a b c : Nat) (h : a ≠ b) (fresh : Bool) :
    continuous d r (some a) b c fresh = false := by
  simp [continuous, h]

-- CTR-WAE-013 already requires verified current world, zero evidence
-- and an authorized caller. Only a first-generation resolution under
-- the original standalone local budget (no policy provider installed)
-- can retain that world check without a due projection. An unavailable
-- remote policy is never a local rule. The service always installs it.
def dispatchEvidence (r : Row) (p : Policy) (world due : Bool) : Bool :=
  decide (world = true ∧ (due = true ∨
    (r.baseline = none ∧ r.kind = .first ∧ r.key.generation = 1 ∧ p = .localRule)))

theorem dispatchWithoutDue (r : Row) (p : Policy) (world : Bool) :
    dispatchEvidence r p world false = true ↔
    world = true ∧ r.baseline = none ∧ r.kind = .first ∧ r.key.generation = 1 ∧ p = .localRule := by
  simp [dispatchEvidence]

theorem mountedAlwaysRequiresDue (r : Row) (x : Nat) (world : Bool) :
    dispatchEvidence r (.remote x) world false = false ∧
    dispatchEvidence r .unavailable world false = false := by
  simp [dispatchEvidence]

-- A dependency wait observed before or after authorization retains the
-- selected actor. Repeating the same wait or rebooting cannot rebind it.
def remember (prior : Option Nat) (actor : Nat) : Option Nat :=
  prior.orElse (fun _ => some actor)

theorem firstActor (x : Nat) (xs : List Nat) :
    xs.foldl remember (remember none x) = some x := by
  change xs.foldl remember (some x) = some x
  induction xs with
  | nil => rfl
  | cons y ys ih => exact ih

end Reentry
