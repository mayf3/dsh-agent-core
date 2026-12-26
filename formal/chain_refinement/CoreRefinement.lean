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

/-- Derive a count independently of the reported set of consumed IDs. -/
def Coupled (m : Model) := m.generation = m.spent.length + if m.phase = .empty then 0 else 1

theorem generations {a b : Model} (h : Trace U a xs b)
    (ha : Coupled a) (init : a.phase = .empty → a.spent = []) : Coupled b := by
  induction h with
  | nil => exact ha
  | @cons a x m xs b e tail ih =>
    apply ih
    · cases e
      case initial ph _ => simp [Coupled,init ph]
      case read => exact ha
      case start ph => simpa [Coupled,ph] using ha
      case delivered ph => simpa [Coupled,ph] using ha
      case review ph => simpa [Coupled,ph] using ha
      case resume ph _ _ _ _ _ _ => simp [Coupled,ph] at ha; simp [Coupled,ha]
      case commit ph => simpa [Coupled,ph] using ha
    · cases e <;> first | exact init | simp

theorem exact_permit {key : String} (h : replay [key] blank xs = some t)
    (done : t.phase = .committed) (gen : t.generation = 2) :
    xs.filterMap charge = [key] := by
  have tr := simulation h
  have n := generations tr (by rfl) (by intro; rfl)
  have v : Valid [key] (view blank) := ⟨by simp [view, blank], by simp [view, blank]⟩
  obtain ⟨⟨_,sub⟩,eq⟩ := conserve tr v
  unfold Coupled at n
  rw [eq] at n
  simp only [view, blank, List.reverse_nil, List.append_nil, List.length_reverse, done, gen] at n
  change 2 = (xs.filterMap charge).length + 1 at n
  rw [eq] at sub
  simp only [view, blank, List.reverse_nil, List.append_nil] at sub
  have len : (xs.filterMap charge).length = 1 := by omega
  obtain ⟨k, hk⟩ := List.length_eq_one_iff.mp len
  rw [hk] at sub ⊢
  have : k = key := List.mem_singleton.mp (sub (by simp))
  rw [this]

open Lean (Json toJson)

section Decoder
-- Use Option.bind itself, keeping bind calls separate in the Lean 4.19
-- compiler. Deeply nested parser continuations otherwise expand at each guard.
@[noinline] private def bindOpt {α β : Type} (x : Option α) (f : α → Option β) : Option β := x.bind f
local instance (priority := high) : Monad Option where
  pure := some
  bind := bindOpt

private def ensure (p : Bool) : Option Unit := if p then some () else none

private def get (j : Json) (k : String) := (j.getObjVal? k).toOption

private def str (j : Json) (k : String) : Option String := do
  let x ← (← get j k).getStr?.toOption
  ensure (!x.isEmpty)
  return x

private def num (j : Json) (k : String) : Option Nat := do
  let n ← (← get j k).getNat?.toOption
  ensure (n ≤ 9007199254740991)
  return n

private def arr (j : Json) (k : String) : Option (List Json) := do
  return (← (← get j k).getArr?.toOption).toList

private def uuid (x : String) : Bool :=
  let h := x.splitOn "-"
  h.map String.length == [8,4,4,4,12] &&
    h.all (·.all (fun c => c.isDigit || ('a' ≤ c && c ≤ 'f')))

private def matchKeys (x y : Json) (ks : List String) : Option Unit := do
  for k in ks do ensure ((← str x k) == (← str y k))

private def identityKeys := ["workflowInstanceId","nodeVisitId","dispatchIntentId","ownerPrincipalId"]

/-- Scope of the assignee-ingress witness. The two authorization observations and
    the four Svc events are independently checked by the joint verifier. -/
structure Subject where
  dto : Json
  original : Json
  plan : Json
  visit : String
  key : String
  old : String
  fresh : String
  version : Nat

private def context (lane d : Json) : Option Unit := do
  let ids := identityKeys ++ ["assistanceCaseId","requesterPrincipalId","resolverPrincipalId"]
  let fields := ids ++ ["activationState","workflowStateVersion","requestEventSequence",
    "resolutionEventSequence","ingress","reason","lastAttemptId"]
  let pairs ← fields.mapM (fun k => do return (k, ← get d k))
  ensure (d == Json.mkObj pairs)
  for k in ids do ensure ((str d k).any uuid)
  ensure (str d "activationState" == some "ACTIVE" && str d "ingress" == some "assignee")
  ensure (get d "reason" == some .null && get d "lastAttemptId" == some .null)
  ensure (str d "ownerPrincipalId" == str d "requesterPrincipalId")
  ensure (str d "workflowInstanceId" == str lane "instance")

private def verifyEvents (lane d link : Json) (v : Nat) : Option Unit := do
  matchKeys d link ["workflowInstanceId","nodeVisitId","assistanceCaseId","resolverPrincipalId"]
  let requested ← num d "requestEventSequence"
  let resolved ← num d "resolutionEventSequence"
  ensure (some resolved == num link "resolutionEventSequence" && some v == num link "workflowStateVersion")
  let events ← arr lane "events"
  let req ← events[1]?
  let res ← events[3]?
  ensure (str req "event_type" == some "ASSISTANCE_REQUESTED" && str res "event_type" == some "ASSISTANCE_RESOLVED")
  ensure (num req "event_sequence" == some requested && num res "event_sequence" == some resolved)
  let eventId ← str link "resolutionEventId"
  ensure (str res "event_id" == some eventId)

private def subject (lane : Json) : Option Subject := do
  let d ← get lane "wec"
  context lane d
  let link ← get lane "link"
  let v ← num d "workflowStateVersion"
  verifyEvents lane d link v
  let receipt ← get lane "resume"
  matchKeys link receipt ["workflowInstanceId","nodeVisitId","assistanceCaseId","verificationReceiptId"]
  ensure (str receipt "intentId" == str d "dispatchIntentId")
  let x ← get lane "export"
  let plan ← get x "plan"
  let before ← get x "original"
  let next ← get x "commit"
  let fresh ← str receipt "resumeTokenId"
  let old ← str receipt "attemptId"
  ensure (some fresh == str plan "attemptId" && some fresh == str next "attemptId")
  ensure (some old == str before "attemptId" && some v == num next "workflowStateVersion")
  ensure (str next "resolveEventId" == str link "resolutionEventId")
  ensure (str receipt "resolveEventId" == str link "resolutionEventId")
  let epoch ← num receipt "eligibilityEpoch"
  ensure (epoch > 0 && num next "eligibilityEpoch" == some epoch)
  ensure (str next "resolvedByPrincipalId" == str d "resolverPrincipalId")
  return ⟨d, before, plan, ← str d "nodeVisitId", ← str d "assistanceCaseId", old, fresh, v⟩

private def settled (probes : List Json) (a : String) : Bool :=
  let relevant := probes.filter fun p => str p "handle" == some ("turn:" ++ a)
  !relevant.isEmpty && relevant.all (fun p => str p "state" == some "settled")

/-- Map one selected native event. Reject other branches rather than
    interpreting stale re-planning or automatic recovery as Owner consumption. -/
private def row (s : Subject) (probes : List Json) (e : Json) : Option Row := do
  matchKeys e s.dto ["workflowInstanceId","nodeVisitId"]
  match ← str e "kind" with
  | "attempt_planned" =>
    matchKeys e s.dto identityKeys
    ensure (str e "deliveryProtocol" == some "write_ahead_v1")
    let a ← str e "attemptId"
    let v ← num e "preDeliveryWorkflowStateVersion"
    if (get e "generation").isNone then
      ensure (a == s.old && (get e "previousAttemptId").isNone &&
        (get e "assistanceResume").isNone && (get e "retryReason").isNone)
      return .initial a v
    let prev ← str e "previousAttemptId"
    ensure (e == s.plan && get e "assistanceResume" == some s.dto && s.version == v)
    ensure (str e "retryReason" == some "owner_assistance_resolved" && settled probes prev)
    return .resume s.key prev a (← num e "generation") (← num s.dto "requestEventSequence")
      (← num s.dto "resolutionEventSequence") v
  | "delivery_started" => return .start
  | "run_delivered" =>
    let a ← str e "requestId"
    ensure (str e "reconciliationHandle" == some ("turn:" ++ a))
    return .delivered a (← num e "workflowStateVersionAtDispatch")
  | "readback_checked" =>
    matchKeys e s.dto identityKeys
    ensure (str e "expectedState" == some "NEEDS_REVIEW" && str e "expectedPhase" == some "reconciled")
    let prior ← get s.original "delivered"
    matchKeys e prior ["agentId"]
    let atMs ← num e "atMs"
    let observed ← num e "observedAtMs"
    let next ← num e "nextCheckAtMs"
    ensure (observed ≤ atMs && atMs < next && num e "failures" == some 0)
    let r ← num e "expectedReadbackRevision"
    ensure (str e "result" == some (if r == 0 then "scheduled" else "still_current"))
    ensure (str e "category" == some "version" && str e "expectedAttemptId" == str e "requestId")
    return .read (← str e "expectedAttemptId") (← num e "expectedGeneration") r
  | "reconciled" =>
    match (← str e "verdict"), (← str e "judgment") with
    | "NEEDS_REVIEW", "run_ended_no_submission" => ensure (settled probes s.old); return .review
    | "SETTLED", "business_commitment_observed" => ensure (settled probes s.fresh); return .commit
    | _, _ => none
  | _ => none

private def snapshot (s : Subject) (t : Cursor) (j : Json) : Option Unit := do
  matchKeys j s.dto identityKeys
  ensure (str j "attemptId" == some t.attempt && num j "generation" == some t.generation)
  ensure (num j "dispatchCount" == some t.generation && num j "preDeliveryWorkflowStateVersion" == some t.baseline)
  ensure ((get j "delivered").bind (str · "requestId") == some t.attempt)
  ensure (str j "deliveryProtocol" == some "write_ahead_v1")
  ensure (num j "workflowStateVersionAtDispatch" == some t.baseline)
  if t.generation == 1 then
    ensure ((get j "consumedAssistanceCaseIds").isNone && (get j "previousAttemptId").isNone)
  else
    ensure (get j "consumedAssistanceCaseIds" == some (toJson t.consumed))
    ensure (str j "retryReason" == some "owner_assistance_resolved")
    ensure (str j "previousAttemptId" == some s.old && get j "assistanceResume" == some s.dto)
  if t.revision == 0 then ensure (get j "readback").isNone
  else
    let r ← get j "readback"
    ensure (num r "revision" == some t.revision && str r "businessOutcome" == some "UNKNOWN")
  let state ← str j "state"
  let phase ← str j "phase"
  match t.phase with
  | .delivered => ensure (state == "ACTIVE" && phase == "run_delivered")
  | .review =>
    ensure (state == "NEEDS_REVIEW" && phase == "reconciled" && str j "judgment" == some "run_ended_no_submission")
    if t.revision == 0 then ensure (j == s.original)
  | .committed =>
    ensure (state == "SETTLED" && phase == "reconciled" && str j "judgment" == some "business_commitment_observed")
  | _ => none

/-- Replay the entire selected Visit. Partition by the capture's exact WAL and
    probe offsets. Each recorded native cut must agree with the Lean projection. -/
def decode (lane sweeps : Json) : Option (Subject × List Row) := do
  let s ← subject lane
  let lines := (← str sweeps "wal").splitOn "\n"
  ensure (lines.getLast? == some "")
  let all ← lines.dropLast.mapM (fun x => (Json.parse x).toOption)
  let probes ← arr sweeps "probes"
  let mut beginAt := 0
  let mut first := 0
  let mut rows := []
  let mut selected := []
  let mut restarted := false
  let mut originalSeen := false
  for cut in ← arr sweeps "history" do
    let stop ← num cut "end"
    let last ← num cut "through"
    ensure (num cut "begin" == some beginAt && beginAt ≤ stop && stop ≤ all.length)
    ensure (num cut "from" == some first && first ≤ last && last ≤ probes.length)
    let fresh := (probes.drop first).take (last - first)
    let purpose ← str cut "purpose"
    if purpose == "restart" then ensure (beginAt == stop)
    for e in (all.drop beginAt).take (stop - beginAt) do
      let id ← str e "nodeVisitId"
      ensure (uuid id)
      if id == s.visit then
        let action ← row s fresh e
        rows := rows ++ [action]
        if purpose == "resume" && str e "kind" != some "readback_checked" then selected := selected ++ [e]
    let t ← replay [s.key] blank rows
    let snapshots ← get cut "snapshots"
    let after ← get snapshots s.visit
    snapshot s t after
    if t.phase == .review && t.revision == 0 then originalSeen := true
    if purpose == "restart" && beginAt == stop && t.phase == .delivered && t.attempt == s.fresh then
      restarted := true
    beginAt := stop
    first := last
  ensure (beginAt == all.length && first == probes.length && restarted && originalSeen)
  ensure (selected.length == 3 && some selected == arr lane "coreLedger")
  return (s, rows)

end Decoder

def check (lane sweeps : Json) : Bool :=
  match decode lane sweeps with
  | none => false
  | some (a, rows) =>
    match replay [a.key] blank rows with
    | none => false
    | some r => decide (r.phase = .committed ∧ r.generation = 2 ∧ r.attempt = a.fresh ∧ r.baseline = a.version)

def Certified (lane sweeps : Json) : Prop :=
  ∃ a rows t, decode lane sweeps = some (a,rows) ∧ replay [a.key] blank rows = some t ∧
    Trace [a.key] (view blank) rows (view t) ∧
    t.phase = .committed ∧ t.generation = 2 ∧ t.attempt = a.fresh ∧ t.baseline = a.version ∧
    rows.filterMap charge = [a.key] ∧ (rows.filterMap charge).Nodup ∧
    (rows.filterMap charge).length ≤ [a.key].length

theorem check_sound (lane sweeps : Json) (h : check lane sweeps = true) : Certified lane sweeps := by
  cases hd : decode lane sweeps with
  | none => simp [check, hd] at h
  | some p =>
    obtain ⟨a,rows⟩ := p
    cases hr : replay [a.key] blank rows with
    | none => simp [check, hd, hr] at h
    | some t =>
      simp only [check, hd, hr, decide_eq_true_eq] at h
      exact ⟨a, rows, t, hd, hr, simulation hr, h.1, h.2.1, h.2.2.1, h.2.2.2,
        exact_permit hr h.1 h.2.1, finite_authorizations hr⟩

end Chain.Core
