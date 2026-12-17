import Std

/-
  HrEscalationFence.lean — Stage 1.5 finite-state fence models for
  AGENT_CORE_TIMER_ESCALATION_V1 contracts CTR-WTE-001 through CTR-WTE-006.

  The slice models:
    1. CTR-WTE-001 closed wake payload / trusted Svc authorization fence.
    2. CTR-WTE-002 durable acceptance before ACK, same-key replay, conflict
       rejection, storage failure and single-owner crash-recovery dispatch.
    3. CTR-WTE-003 deterministic execution-unrunnable feedback key, bounded
       retry and immediate stop on Svc 409.
    4. CTR-WTE-004 stale-generation / terminal Svc readback zero-side-effect
       STOP_NOOP transition.
    5. CTR-WTE-005 no HR full-scan polling job registration.
    6. CTR-WTE-006 Feishu delivery success never replacing Svc authority.

  This is a bounded transition-system model of the Core-side fences, not a
  JavaScript refinement proof, filesystem durability proof or production run.
-/
namespace DshAgentCore.HrEscalationFence

/-! ## CTR-WTE-001: closed payload, method, scope and trusted-Svc fence -/

inductive HttpMethod where
  | post
  | get
  | put
  deriving DecidableEq, Repr

inductive Scope where
  | workflowExecute
  | otherScope
  deriving DecidableEq, Repr

inductive PrincipalKind where
  | service
  | human
  | anonymous
  deriving DecidableEq, Repr

inductive WakePhase where
  | hrEscalation
  | otherPhase
  deriving DecidableEq, Repr

/-- Closed escalation reason set from CTR-WTE-001. -/
inductive WakeReason where
  | agentNotFound
  | agentDisabled
  | slaExhausted
  | ownerUnassigned
  | govEscalation
  deriving DecidableEq, Repr

/-- Canonical identity key of one HR escalation wake. -/
structure WakeKey where
  workflowInstanceId : Nat
  nodeVisitId : Nat
  reason : WakeReason
  generation : Nat
  deriving DecidableEq, Repr

structure WakePayload where
  key : WakeKey
  ownerPrincipalId : Option Nat
  targetAgentId : Option Nat
  deadlineTick : Nat
  deriving DecidableEq, Repr

/-- Boundary request fields presented to the product-api handler. -/
structure WakeRequest where
  method : HttpMethod
  tokenValid : Bool
  scope : Scope
  principalKind : PrincipalKind
  trustedSvcPrincipal : Bool
  trustedClientId : Bool
  phase : WakePhase
  closedPayload : Bool
  extraQuery : Bool
  requestIdFormatOk : Bool
  requestIdKey : WakeKey
  payload : WakePayload
  deriving DecidableEq, Repr

inductive AuthCheck where
  | ok
  | unauthenticated
  | forbidden
  deriving DecidableEq, Repr

/-- Mirror of workflowExecutionTokenVerifier scope and trusted Svc identity checks. -/
def checkAuth (r : WakeRequest) : AuthCheck :=
  if r.tokenValid then
    if r.scope = .workflowExecute then
      if r.principalKind = .service then
        if r.trustedSvcPrincipal then
          if r.trustedClientId then .ok else .forbidden
        else .forbidden
      else .forbidden
    else .forbidden
  else .unauthenticated

/-- Closed JSON field set, closed phase, exact requestId and positive generation. -/
def WakePayloadClosed (r : WakeRequest) : Prop :=
  r.phase = .hrEscalation ∧
  r.closedPayload = true ∧
  r.extraQuery = false ∧
  r.requestIdFormatOk = true ∧
  r.requestIdKey = r.payload.key ∧
  0 < r.payload.key.generation

/-! ## CTR-WTE-002: durable acceptance, idempotency and crash recovery -/

inductive StoredWakeState where
  | pending
  | dispatched
  | completed
  deriving DecidableEq, Repr

structure StoredWake where
  payload : WakePayload
  state : StoredWakeState
  deriving DecidableEq, Repr

def findRecord (k : WakeKey) : List StoredWake → Option StoredWake
  | [] => none
  | rec :: rest =>
      if rec.payload.key = k then some rec else findRecord k rest

def keysOf (records : List StoredWake) : List WakeKey :=
  records.map (fun rec => rec.payload.key)

inductive WakeHTTP where
  | ok (requestId : WakeKey)
  | badRequest
  | unauthenticated
  | forbidden
  | methodNotAllowed
  | conflict
  | unavailable
  deriving DecidableEq, Repr

def WakeHTTP.status : WakeHTTP → Nat
  | .ok _ => 200
  | .badRequest => 400
  | .unauthenticated => 401
  | .forbidden => 403
  | .methodNotAllowed => 405
  | .conflict => 409
  | .unavailable => 503

inductive StoreOp where
  | persistOk
  | persistFail
  deriving DecidableEq, Repr

structure AdmissionState where
  store : List StoredWake
  lastHttp : Option WakeHTTP
  taskSpawns : List WakeKey
  deriving DecidableEq, Repr

def initAdmission : AdmissionState :=
  { store := [], lastHttp := none, taskSpawns := [] }

/-- One HTTP request attempt against the durable acceptance store. -/
inductive WakeStep :
    AdmissionState → WakeRequest → StoreOp → WakeHTTP → AdmissionState → Prop where
  | methodRejected (s : AdmissionState) (r : WakeRequest) (op : StoreOp)
      (hMethod : r.method ≠ .post) :
      WakeStep s r op .methodNotAllowed
        { s with lastHttp := some .methodNotAllowed }

  | unauthenticated (s : AdmissionState) (r : WakeRequest) (op : StoreOp)
      (hMethod : r.method = .post)
      (hAuth : checkAuth r = .unauthenticated) :
      WakeStep s r op .unauthenticated
        { s with lastHttp := some .unauthenticated }

  | forbidden (s : AdmissionState) (r : WakeRequest) (op : StoreOp)
      (hMethod : r.method = .post)
      (hAuth : checkAuth r = .forbidden) :
      WakeStep s r op .forbidden
        { s with lastHttp := some .forbidden }

  | badRequest (s : AdmissionState) (r : WakeRequest) (op : StoreOp)
      (hMethod : r.method = .post)
      (hAuth : checkAuth r = .ok)
      (hPayload : ¬ WakePayloadClosed r) :
      WakeStep s r op .badRequest
        { s with lastHttp := some .badRequest }

  | replaySame (s : AdmissionState) (r : WakeRequest) (op : StoreOp)
      (rec : StoredWake)
      (hMethod : r.method = .post)
      (hAuth : checkAuth r = .ok)
      (hPayload : WakePayloadClosed r)
      (hFind : findRecord r.payload.key s.store = some rec)
      (hSame : rec.payload = r.payload) :
      WakeStep s r op (.ok r.payload.key)
        { s with lastHttp := some (.ok r.payload.key) }

  | conflict (s : AdmissionState) (r : WakeRequest) (op : StoreOp)
      (rec : StoredWake)
      (hMethod : r.method = .post)
      (hAuth : checkAuth r = .ok)
      (hPayload : WakePayloadClosed r)
      (hFind : findRecord r.payload.key s.store = some rec)
      (hDiff : rec.payload ≠ r.payload) :
      WakeStep s r op .conflict
        { s with lastHttp := some .conflict }

  | persistAccepted (s : AdmissionState) (r : WakeRequest) (op : StoreOp)
      (hMethod : r.method = .post)
      (hAuth : checkAuth r = .ok)
      (hPayload : WakePayloadClosed r)
      (hNew : findRecord r.payload.key s.store = none)
      (hOp : op = .persistOk) :
      WakeStep s r op (.ok r.payload.key)
        { s with
          store := { payload := r.payload, state := .pending } :: s.store
          lastHttp := some (.ok r.payload.key)
          taskSpawns := r.payload.key :: s.taskSpawns }

  | persistFailed (s : AdmissionState) (r : WakeRequest) (op : StoreOp)
      (hMethod : r.method = .post)
      (hAuth : checkAuth r = .ok)
      (hPayload : WakePayloadClosed r)
      (hNew : findRecord r.payload.key s.store = none)
      (hOp : op = .persistFail) :
      WakeStep s r op .unavailable
        { s with lastHttp := some .unavailable }

inductive AdmissionReachable : AdmissionState → Prop where
  | init : AdmissionReachable initAdmission
  | step {s s' : AdmissionState} {r : WakeRequest} {op : StoreOp} {http : WakeHTTP} :
      AdmissionReachable s → WakeStep s r op http s' → AdmissionReachable s'

structure AdmissionInv (s : AdmissionState) : Prop where
  spawnNodup : s.taskSpawns.Nodup
  spawnStored : ∀ k ∈ s.taskSpawns, ∃ rec ∈ s.store, rec.payload.key = k
  storeKeyNodup : (keysOf s.store).Nodup
  lastOkStored : ∀ k, s.lastHttp = some (.ok k) →
    ∃ rec ∈ s.store, rec.payload.key = k

/-! ### Store lookup lemmas -/

theorem findRecord_mem {k : WakeKey} {records : List StoredWake} {rec : StoredWake}
    (h : findRecord k records = some rec) : rec ∈ records := by
  induction records with
  | nil => simp [findRecord] at h
  | cons r rest ih =>
    by_cases hk : r.payload.key = k
    · have hr : findRecord k (r :: rest) = some r := by simp [findRecord, hk]
      rw [hr] at h
      injection h with heq
      subst heq
      exact List.mem_cons_self
    · have hrest : findRecord k rest = some rec := by
        simpa [findRecord, hk] using h
      exact List.mem_cons_of_mem r (ih hrest)

theorem findRecord_key_eq {k : WakeKey} {records : List StoredWake} {rec : StoredWake}
    (h : findRecord k records = some rec) : rec.payload.key = k := by
  induction records with
  | nil => simp [findRecord] at h
  | cons r rest ih =>
    by_cases hk : r.payload.key = k
    · have hr : findRecord k (r :: rest) = some r := by simp [findRecord, hk]
      rw [hr] at h
      injection h with heq
      subst heq
      exact hk
    · have hrest : findRecord k rest = some rec := by
        simpa [findRecord, hk] using h
      exact ih hrest

theorem findRecord_none_not_mem_keys {k : WakeKey} {records : List StoredWake}
    (h : findRecord k records = none) : k ∉ keysOf records := by
  induction records with
  | nil => simp [keysOf]
  | cons r rest ih =>
    by_cases hk : r.payload.key = k
    · have hr : findRecord k (r :: rest) = some r := by simp [findRecord, hk]
      rw [hr] at h
      cases h
    · have hrest : findRecord k rest = none := by
        simpa [findRecord, hk] using h
      have hih := ih hrest
      intro hmem
      simp only [keysOf, List.map_cons, List.mem_cons] at hmem
      rcases hmem with hEq | hmem'
      · exact hk hEq.symm
      · exact hih hmem'

/-! ### Admission invariant and primary contract theorems -/

theorem admissionInv_init : AdmissionInv initAdmission := by
  refine
    { spawnNodup := by simp [initAdmission]
      spawnStored := by intro k hk; simp [initAdmission] at hk
      storeKeyNodup := by simp [initAdmission, keysOf]
      lastOkStored := by intro k h; simp [initAdmission] at h }

theorem admissionInv_step {s s' : AdmissionState} {r : WakeRequest}
    {op : StoreOp} {http : WakeHTTP}
    (hInv : AdmissionInv s) (hStep : WakeStep s r op http s') : AdmissionInv s' := by
  cases hStep with
  | methodRejected hMethod =>
    refine ⟨hInv.spawnNodup, hInv.spawnStored, hInv.storeKeyNodup, ?_⟩
    intro k hk
    simp at hk
  | unauthenticated hMethod hAuth =>
    refine ⟨hInv.spawnNodup, hInv.spawnStored, hInv.storeKeyNodup, ?_⟩
    intro k hk
    simp at hk
  | forbidden hMethod hAuth =>
    refine ⟨hInv.spawnNodup, hInv.spawnStored, hInv.storeKeyNodup, ?_⟩
    intro k hk
    simp at hk
  | badRequest hMethod hAuth hPayload =>
    refine ⟨hInv.spawnNodup, hInv.spawnStored, hInv.storeKeyNodup, ?_⟩
    intro k hk
    simp at hk
  | replaySame rec hMethod hAuth hPayload hFind hSame =>
    refine ⟨hInv.spawnNodup, hInv.spawnStored, hInv.storeKeyNodup, ?_⟩
    intro k hk
    simp only [Option.some.injEq, WakeHTTP.ok.injEq] at hk
    subst hk
    exact ⟨rec, findRecord_mem hFind, findRecord_key_eq hFind⟩
  | conflict rec hMethod hAuth hPayload hFind hDiff =>
    refine ⟨hInv.spawnNodup, hInv.spawnStored, hInv.storeKeyNodup, ?_⟩
    intro k hk
    simp at hk
  | persistAccepted hMethod hAuth hPayload hNew hOp =>
    have hNotStore : r.payload.key ∉ keysOf s.store :=
      findRecord_none_not_mem_keys hNew
    have hNotMem : r.payload.key ∉ s.taskSpawns := by
      intro hmem
      obtain ⟨rec, hrecMem, hrecKey⟩ := hInv.spawnStored r.payload.key hmem
      apply hNotStore
      simp only [keysOf, List.mem_map]
      exact ⟨rec, hrecMem, hrecKey⟩
    have hSpawnNodup : (r.payload.key :: s.taskSpawns).Nodup :=
      List.nodup_cons.mpr ⟨hNotMem, hInv.spawnNodup⟩
    have hSpawnStored : ∀ k ∈ r.payload.key :: s.taskSpawns,
        ∃ rec ∈ ({ payload := r.payload, state := .pending } : StoredWake) :: s.store,
          rec.payload.key = k := by
      intro k hk
      rcases List.mem_cons.mp hk with rfl | hkOld
      · exact ⟨{ payload := r.payload, state := .pending },
          List.mem_cons_self, rfl⟩
      · obtain ⟨rec, hrecMem, hrecKey⟩ := hInv.spawnStored k hkOld
        exact ⟨rec, List.mem_cons_of_mem _ hrecMem, hrecKey⟩
    have hStoreNodup : (keysOf
        (({ payload := r.payload, state := .pending } : StoredWake) :: s.store)).Nodup := by
      change (r.payload.key :: keysOf s.store).Nodup
      exact List.nodup_cons.mpr ⟨hNotStore, hInv.storeKeyNodup⟩
    refine ⟨hSpawnNodup, hSpawnStored, hStoreNodup, ?_⟩
    intro k hk
    simp only [Option.some.injEq, WakeHTTP.ok.injEq] at hk
    subst hk
    exact ⟨{ payload := r.payload, state := .pending }, List.mem_cons_self, rfl⟩
  | persistFailed hMethod hAuth hPayload hNew hOp =>
    refine ⟨hInv.spawnNodup, hInv.spawnStored, hInv.storeKeyNodup, ?_⟩
    intro k hk
    simp at hk

theorem admissionInv_reachable {s : AdmissionState} (h : AdmissionReachable s) :
    AdmissionInv s := by
  induction h with
  | init => exact admissionInv_init
  | step _ hStep ih => exact admissionInv_step ih hStep

theorem task_spawn_at_most_once {s : AdmissionState} (h : AdmissionReachable s) :
    s.taskSpawns.Nodup :=
  (admissionInv_reachable h).spawnNodup

theorem reachable_ok_response_has_stored_record {s : AdmissionState}
    (h : AdmissionReachable s) {k : WakeKey}
    (hHttp : s.lastHttp = some (.ok k)) :
    ∃ rec ∈ s.store, rec.payload.key = k :=
  (admissionInv_reachable h).lastOkStored k hHttp

theorem accepted_request_passes_closed_payload_fence
    {s s' : AdmissionState} {r : WakeRequest} {op : StoreOp} {k : WakeKey}
    (hStep : WakeStep s r op (.ok k) s') :
    r.method = .post ∧ checkAuth r = .ok ∧ WakePayloadClosed r ∧
    r.payload.key = k ∧
    ∃ rec ∈ s'.store, rec.payload.key = k ∧ rec.payload = r.payload := by
  cases hStep with
  | replaySame rec hMethod hAuth hPayload hFind hSame =>
    refine ⟨hMethod, hAuth, hPayload, rfl, ?_⟩
    refine ⟨rec, findRecord_mem hFind, findRecord_key_eq hFind, hSame⟩
  | persistAccepted hMethod hAuth hPayload hNew hOp =>
    refine ⟨hMethod, hAuth, hPayload, rfl, ?_⟩
    exact ⟨{ payload := r.payload, state := .pending },
      List.mem_cons_self, rfl, rfl⟩

theorem accepted_request_has_durable_record
    {s s' : AdmissionState} {r : WakeRequest} {op : StoreOp} {k : WakeKey}
    (hStep : WakeStep s r op (.ok k) s') :
    ∃ rec ∈ s'.store, rec.payload.key = k ∧ rec.payload = r.payload := by
  have h := accepted_request_passes_closed_payload_fence hStep
  exact h.2.2.2.2

theorem non_acceptance_zero_persistence
    {s s' : AdmissionState} {r : WakeRequest} {op : StoreOp} {http : WakeHTTP}
    (hStep : WakeStep s r op http s') (hStatus : http.status ≠ 200) :
    s'.store = s.store ∧ s'.taskSpawns = s.taskSpawns := by
  cases hStep with
  | methodRejected hMethod => exact ⟨rfl, rfl⟩
  | unauthenticated hMethod hAuth => exact ⟨rfl, rfl⟩
  | forbidden hMethod hAuth => exact ⟨rfl, rfl⟩
  | badRequest hMethod hAuth hPayload => exact ⟨rfl, rfl⟩
  | replaySame rec hMethod hAuth hPayload hFind hSame =>
    simp [WakeHTTP.status] at hStatus
  | conflict rec hMethod hAuth hPayload hFind hDiff => exact ⟨rfl, rfl⟩
  | persistAccepted hMethod hAuth hPayload hNew hOp =>
    simp [WakeHTTP.status] at hStatus
  | persistFailed hMethod hAuth hPayload hNew hOp => exact ⟨rfl, rfl⟩

theorem method_rejection_405_zero_persistence
    {s s' : AdmissionState} {r : WakeRequest} {op : StoreOp}
    (hStep : WakeStep s r op .methodNotAllowed s') :
    r.method ≠ .post ∧ s'.store = s.store ∧ s'.taskSpawns = s.taskSpawns := by
  cases hStep with
  | methodRejected hMethod => exact ⟨hMethod, rfl, rfl⟩

theorem authentication_failure_401_403_zero_persistence
    {s s' : AdmissionState} {r : WakeRequest} {op : StoreOp}
    (hStep : WakeStep s r op .unauthenticated s') :
    checkAuth r = .unauthenticated ∧ s'.store = s.store ∧
      s'.taskSpawns = s.taskSpawns := by
  cases hStep with
  | unauthenticated hMethod hAuth => exact ⟨hAuth, rfl, rfl⟩

theorem forbidden_403_zero_persistence
    {s s' : AdmissionState} {r : WakeRequest} {op : StoreOp}
    (hStep : WakeStep s r op .forbidden s') :
    checkAuth r = .forbidden ∧ s'.store = s.store ∧
      s'.taskSpawns = s.taskSpawns := by
  cases hStep with
  | forbidden hMethod hAuth => exact ⟨hAuth, rfl, rfl⟩

theorem malformed_payload_rejection_400_zero_persistence
    {s s' : AdmissionState} {r : WakeRequest} {op : StoreOp}
    (hStep : WakeStep s r op .badRequest s') :
    r.method = .post ∧ checkAuth r = .ok ∧ ¬ WakePayloadClosed r ∧
      s'.store = s.store ∧ s'.taskSpawns = s.taskSpawns := by
  cases hStep with
  | badRequest hMethod hAuth hPayload =>
    exact ⟨hMethod, hAuth, hPayload, rfl, rfl⟩

theorem same_key_same_payload_reuses_without_duplicate_task
    {s s' : AdmissionState} {r : WakeRequest} {op : StoreOp} {rec : StoredWake}
    (hStep : WakeStep s r op (.ok r.payload.key) s')
    (hFind : findRecord r.payload.key s.store = some rec)
    (_hSame : rec.payload = r.payload) :
    s'.store = s.store ∧ s'.taskSpawns = s.taskSpawns := by
  cases hStep with
  | replaySame rec0 hMethod hAuth hPayload hFind0 hSame0 =>
    exact ⟨rfl, rfl⟩
  | persistAccepted hMethod hAuth hPayload hNew hOp =>
    rw [hFind] at hNew
    cases hNew

theorem same_key_different_payload_conflict_no_overwrite
    {s s' : AdmissionState} {r : WakeRequest} {op : StoreOp}
    (hStep : WakeStep s r op .conflict s') :
    (∃ rec, findRecord r.payload.key s.store = some rec ∧
      rec.payload ≠ r.payload) ∧
      s'.store = s.store ∧ s'.taskSpawns = s.taskSpawns := by
  cases hStep with
  | conflict rec hMethod hAuth hPayload hFind hDiff =>
    exact ⟨⟨rec, hFind, hDiff⟩, rfl, rfl⟩

theorem storage_failure_returns_503_without_ack
    {s s' : AdmissionState} {r : WakeRequest} {op : StoreOp}
    (hStep : WakeStep s r op .unavailable s') :
    op = .persistFail ∧ findRecord r.payload.key s.store = none ∧
      s'.store = s.store ∧ s'.taskSpawns = s.taskSpawns ∧
      WakeHTTP.status .unavailable = 503 := by
  cases hStep with
  | persistFailed hMethod hAuth hPayload hNew hOp =>
    exact ⟨hOp, hNew, rfl, rfl, rfl⟩

/-! ### CTR-WTE-002 crash recovery and single-owner dispatch -/

def setRecordState (k : WakeKey) (st : StoredWakeState) :
    List StoredWake → List StoredWake
  | [] => []
  | rec :: rest =>
      if rec.payload.key = k then
        { rec with state := st } :: rest
      else
        rec :: setRecordState k st rest

theorem keysOf_setRecordState (k : WakeKey) (st : StoredWakeState)
    (records : List StoredWake) :
    keysOf (setRecordState k st records) = keysOf records := by
  induction records with
  | nil => rfl
  | cons r rest ih =>
    by_cases hk : r.payload.key = k
    · have hstep : setRecordState k st (r :: rest) =
          { r with state := st } :: rest := by
        simp [setRecordState, hk]
      rw [hstep]
      simp [keysOf]
    · have hstep : setRecordState k st (r :: rest) =
          r :: setRecordState k st rest := by
        simp [setRecordState, hk]
      rw [hstep]
      simp only [keysOf, List.map_cons] at ih ⊢
      rw [ih]

theorem findRecord_setRecordState {records : List StoredWake} {k : WakeKey}
    {rec : StoredWake} (h : findRecord k records = some rec) (st : StoredWakeState) :
    findRecord k (setRecordState k st records) = some { rec with state := st } := by
  induction records with
  | nil => simp [findRecord] at h
  | cons r rest ih =>
    by_cases hk : r.payload.key = k
    · have hr : findRecord k (r :: rest) = some r := by simp [findRecord, hk]
      rw [hr] at h
      injection h with heq
      subst heq
      simp [setRecordState, findRecord, hk]
    · have hrest : findRecord k rest = some rec := by
        simpa [findRecord, hk] using h
      have hih := ih hrest
      simp [setRecordState, findRecord, hk, hih]

theorem findRecord_setRecordState_ne_eq {k l : WakeKey} (hne : l ≠ k)
    (st : StoredWakeState) (records : List StoredWake) :
    findRecord l (setRecordState k st records) = findRecord l records := by
  induction records with
  | nil => rfl
  | cons r rest ih =>
    by_cases hk : r.payload.key = k
    · have hlk : r.payload.key ≠ l := fun hEq => hne (hEq.symm.trans hk)
      have hkl : k ≠ l := fun hEq => hne hEq.symm
      simp [setRecordState, findRecord, hk, hlk, hkl]
    · by_cases hl : r.payload.key = l
      · have hkl : k ≠ l := fun hEq => hne hEq.symm
        simp [setRecordState, findRecord, hk, hl, hne, hkl]
      · simp [setRecordState, findRecord, hk, hl, ih]

inductive DispatchAction where
  | resume (k : WakeKey)
  | complete (k : WakeKey)
  | restart
  deriving DecidableEq, Repr

structure DispatchState where
  records : List StoredWake
  dispatchLog : List WakeKey
  deriving DecidableEq, Repr

def initDispatch (records : List StoredWake) : DispatchState :=
  { records := records, dispatchLog := [] }

/-- Restart recovery only resumes pending records; terminal/in-flight records stay put. -/
inductive DispatchStep : DispatchState → DispatchAction → DispatchState → Prop where
  | restart (s : DispatchState) : DispatchStep s .restart s

  | resumePending (s : DispatchState) (k : WakeKey) (rec : StoredWake)
      (hFind : findRecord k s.records = some rec)
      (hPending : rec.state = .pending) :
      DispatchStep s (.resume k)
        { records := setRecordState k .dispatched s.records
          dispatchLog := k :: s.dispatchLog }

  | completeDispatched (s : DispatchState) (k : WakeKey) (rec : StoredWake)
      (hFind : findRecord k s.records = some rec)
      (hDispatched : rec.state = .dispatched) :
      DispatchStep s (.complete k)
        { s with records := setRecordState k .completed s.records }

inductive DispatchReachable : DispatchState → Prop where
  | init (records : List StoredWake)
      (hNodup : (keysOf records).Nodup)
      (hPending : ∀ rec ∈ records, rec.state = .pending) :
      DispatchReachable (initDispatch records)
  | step {s s' : DispatchState} {a : DispatchAction} :
      DispatchReachable s → DispatchStep s a s' → DispatchReachable s'

structure DispatchInv (s : DispatchState) : Prop where
  recordsKeyNodup : (keysOf s.records).Nodup
  logNodup : s.dispatchLog.Nodup
  pendingNotLogged : ∀ k rec, findRecord k s.records = some rec →
    rec.state = .pending → k ∉ s.dispatchLog
  dispatchedLogged : ∀ k rec, findRecord k s.records = some rec →
    rec.state = .dispatched → k ∈ s.dispatchLog
  completedLogged : ∀ k rec, findRecord k s.records = some rec →
    rec.state = .completed → k ∈ s.dispatchLog

theorem dispatchInv_init (records : List StoredWake)
    (hNodup : (keysOf records).Nodup)
    (hPending : ∀ rec ∈ records, rec.state = .pending) :
    DispatchInv (initDispatch records) := by
  refine
    { recordsKeyNodup := hNodup
      logNodup := by simp [initDispatch]
      pendingNotLogged := by intro k rec hFind hPend; simp [initDispatch]
      dispatchedLogged := by
        intro k rec hFind hDisp
        have hmem := findRecord_mem hFind
        have hp := hPending rec hmem
        rw [hp] at hDisp
        cases hDisp
      completedLogged := by
        intro k rec hFind hComp
        have hmem := findRecord_mem hFind
        have hp := hPending rec hmem
        rw [hp] at hComp
        cases hComp }

theorem dispatchInv_resume {s : DispatchState} {k : WakeKey} {rec : StoredWake}
    (hInv : DispatchInv s)
    (hFind : findRecord k s.records = some rec)
    (hPending : rec.state = .pending) :
    DispatchInv
      { records := setRecordState k .dispatched s.records
        dispatchLog := k :: s.dispatchLog } := by
  have hNewFind : findRecord k (setRecordState k .dispatched s.records) =
      some { rec with state := .dispatched } :=
    findRecord_setRecordState hFind .dispatched
  have hNotLogged : k ∉ s.dispatchLog :=
    hInv.pendingNotLogged k rec hFind hPending
  refine
    { recordsKeyNodup := by
        rw [keysOf_setRecordState k .dispatched s.records]
        exact hInv.recordsKeyNodup
      logNodup := List.nodup_cons.mpr ⟨hNotLogged, hInv.logNodup⟩
      pendingNotLogged := ?_
      dispatchedLogged := ?_
      completedLogged := ?_ }
  · intro l recL hFindL hPendL
    by_cases hlk : l = k
    · subst l
      rw [hNewFind] at hFindL
      injection hFindL with hEq
      rw [← hEq] at hPendL
      cases hPendL
    · have hOld : findRecord l s.records = some recL := by
        rwa [findRecord_setRecordState_ne_eq hlk .dispatched s.records] at hFindL
      have hNot := hInv.pendingNotLogged l recL hOld hPendL
      intro hmem
      rcases List.mem_cons.mp hmem with heq | hmemOld
      · exact hlk heq
      · exact hNot hmemOld
  · intro l recL hFindL hDispL
    by_cases hlk : l = k
    · subst l
      exact List.mem_cons_self
    · have hOld : findRecord l s.records = some recL := by
        rwa [findRecord_setRecordState_ne_eq hlk .dispatched s.records] at hFindL
      exact List.mem_cons_of_mem k (hInv.dispatchedLogged l recL hOld hDispL)
  · intro l recL hFindL hCompL
    by_cases hlk : l = k
    · subst l
      exact List.mem_cons_self
    · have hOld : findRecord l s.records = some recL := by
        rwa [findRecord_setRecordState_ne_eq hlk .dispatched s.records] at hFindL
      exact List.mem_cons_of_mem k (hInv.completedLogged l recL hOld hCompL)

theorem dispatchInv_complete {s : DispatchState} {k : WakeKey} {rec : StoredWake}
    (hInv : DispatchInv s)
    (hFind : findRecord k s.records = some rec)
    (hDispatched : rec.state = .dispatched) :
    DispatchInv { s with records := setRecordState k .completed s.records } := by
  have hNewFind : findRecord k (setRecordState k .completed s.records) =
      some { rec with state := .completed } :=
    findRecord_setRecordState hFind .completed
  refine
    { recordsKeyNodup := by
        rw [keysOf_setRecordState k .completed s.records]
        exact hInv.recordsKeyNodup
      logNodup := hInv.logNodup
      pendingNotLogged := ?_
      dispatchedLogged := ?_
      completedLogged := ?_ }
  · intro l recL hFindL hPendL
    by_cases hlk : l = k
    · subst l
      rw [hNewFind] at hFindL
      injection hFindL with hEq
      rw [← hEq] at hPendL
      cases hPendL
    · have hOld : findRecord l s.records = some recL := by
        rwa [findRecord_setRecordState_ne_eq hlk .completed s.records] at hFindL
      exact hInv.pendingNotLogged l recL hOld hPendL
  · intro l recL hFindL hDispL
    by_cases hlk : l = k
    · subst l
      rw [hNewFind] at hFindL
      injection hFindL with hEq
      rw [← hEq] at hDispL
      cases hDispL
    · have hOld : findRecord l s.records = some recL := by
        rwa [findRecord_setRecordState_ne_eq hlk .completed s.records] at hFindL
      exact hInv.dispatchedLogged l recL hOld hDispL
  · intro l recL hFindL hCompL
    by_cases hlk : l = k
    · subst l
      exact hInv.dispatchedLogged k rec hFind hDispatched
    · have hOld : findRecord l s.records = some recL := by
        rwa [findRecord_setRecordState_ne_eq hlk .completed s.records] at hFindL
      exact hInv.completedLogged l recL hOld hCompL

theorem dispatchInv_reachable {s : DispatchState} (h : DispatchReachable s) :
    DispatchInv s := by
  induction h with
  | init records hNodup hPending =>
    exact dispatchInv_init records hNodup hPending
  | step _ hStep ih =>
    cases hStep with
    | restart => exact ih
    | resumePending k rec hFind hPending =>
      exact dispatchInv_resume ih hFind hPending
    | completeDispatched k rec hFind hDispatched =>
      exact dispatchInv_complete ih hFind hDispatched

theorem dispatched_or_completed_never_resumed
    {s : DispatchState} {k : WakeKey} {rec : StoredWake}
    (hFind : findRecord k s.records = some rec)
    (hState : rec.state = .dispatched ∨ rec.state = .completed) :
    ∀ s', ¬ DispatchStep s (.resume k) s' := by
  intro s' hStep
  cases hStep with
  | resumePending k0 rec0 hFind0 hPending0 =>
    rw [hFind] at hFind0
    injection hFind0 with hEq
    rw [hEq] at hState
    rcases hState with hD | hC
    · rw [hD] at hPending0
      cases hPending0
    · rw [hC] at hPending0
      cases hPending0

theorem restart_recovery_resumes_pending_once
    (records : List StoredWake) {k : WakeKey} {rec : StoredWake}
    (hNodup : (keysOf records).Nodup)
    (hAllPending : ∀ r ∈ records, r.state = .pending)
    (hFind : findRecord k records = some rec) :
    ∃ s1 s2 : DispatchState,
      DispatchReachable s1 ∧
      DispatchStep (initDispatch records) .restart s1 ∧
      DispatchStep s1 (.resume k) s2 ∧
      findRecord k s2.records = some { rec with state := .dispatched } ∧
      k ∈ s2.dispatchLog ∧
      (∀ s3, ¬ DispatchStep s2 (.resume k) s3) := by
  let s1 : DispatchState := initDispatch records
  have hReach : DispatchReachable s1 := DispatchReachable.init records hNodup hAllPending
  have hRestart : DispatchStep s1 .restart s1 := DispatchStep.restart s1
  have hPendingRec : rec.state = .pending :=
    hAllPending rec (findRecord_mem hFind)
  let s2 : DispatchState :=
    { records := setRecordState k .dispatched records
      dispatchLog := k :: [] }
  have hResume : DispatchStep s1 (.resume k) s2 :=
    DispatchStep.resumePending s1 k rec hFind hPendingRec
  have hS2Find : findRecord k s2.records = some { rec with state := .dispatched } :=
    findRecord_setRecordState hFind .dispatched
  have hMem : k ∈ s2.dispatchLog := List.mem_cons_self
  have hNoMore : ∀ s3, ¬ DispatchStep s2 (.resume k) s3 :=
    dispatched_or_completed_never_resumed hS2Find (Or.inl rfl)
  exact ⟨s1, s2, hReach, hRestart, hResume, hS2Find, hMem, hNoMore⟩

/-! ## CTR-WTE-004: stale generation / terminal readback STOP_NOOP -/

inductive InstanceStatus where
  | active
  | recovered
  | terminal
  deriving DecidableEq, Repr

structure SvcReadback where
  status : InstanceStatus
  generation : Nat
  deriving DecidableEq, Repr

def staleReadback (wakeGeneration : Nat) (rb : SvcReadback) : Prop :=
  rb.status ≠ .active ∨ rb.generation > wakeGeneration

instance (wakeGeneration : Nat) (rb : SvcReadback) :
    Decidable (staleReadback wakeGeneration rb) :=
  inferInstanceAs (Decidable (_ ∨ _))

inductive HandlerPhase where
  | awaitingReadback
  | stopNoop
  | executing
  deriving DecidableEq, Repr

inductive HandlerAction where
  | readback (rb : SvcReadback)
  | brokerWrite
  | svcWrite
  deriving DecidableEq, Repr

structure HandlerState where
  wakeGeneration : Nat
  phase : HandlerPhase
  brokerWrites : Nat
  svcWrites : Nat
  deriving DecidableEq, Repr

def initHandler (g : Nat) : HandlerState :=
  { wakeGeneration := g, phase := .awaitingReadback,
    brokerWrites := 0, svcWrites := 0 }

inductive HandlerStep : HandlerState → HandlerAction → HandlerState → Prop where
  | readbackStale (s : HandlerState) (rb : SvcReadback)
      (hWait : s.phase = .awaitingReadback)
      (hStale : staleReadback s.wakeGeneration rb) :
      HandlerStep s (.readback rb) { s with phase := .stopNoop }

  | readbackFresh (s : HandlerState) (rb : SvcReadback)
      (hWait : s.phase = .awaitingReadback)
      (hFresh : ¬ staleReadback s.wakeGeneration rb) :
      HandlerStep s (.readback rb) { s with phase := .executing }

  | brokerWriteStep (s : HandlerState)
      (hExec : s.phase = .executing) :
      HandlerStep s .brokerWrite { s with brokerWrites := s.brokerWrites + 1 }

  | svcWriteStep (s : HandlerState)
      (hExec : s.phase = .executing) :
      HandlerStep s .svcWrite { s with svcWrites := s.svcWrites + 1 }

inductive HandlerReachable (g : Nat) : HandlerState → Prop where
  | init : HandlerReachable g (initHandler g)
  | step {s s' : HandlerState} {a : HandlerAction} :
      HandlerReachable g s → HandlerStep s a s' → HandlerReachable g s'

structure HandlerInv (g : Nat) (s : HandlerState) : Prop where
  wakeFixed : s.wakeGeneration = g
  awaitingZeroWrites : s.phase = .awaitingReadback →
    s.brokerWrites = 0 ∧ s.svcWrites = 0
  stopNoopZeroWrites : s.phase = .stopNoop →
    s.brokerWrites = 0 ∧ s.svcWrites = 0

theorem handlerInv_init (g : Nat) : HandlerInv g (initHandler g) := by
  refine
    { wakeFixed := rfl
      awaitingZeroWrites := by intro _; exact ⟨rfl, rfl⟩
      stopNoopZeroWrites := by intro h; simp [initHandler] at h }

theorem handlerInv_step {g : Nat} {s s' : HandlerState} {a : HandlerAction}
    (hInv : HandlerInv g s) (hStep : HandlerStep s a s') : HandlerInv g s' := by
  cases hStep with
  | readbackStale rb hWait hStale =>
    have hw := hInv.awaitingZeroWrites hWait
    refine
      { wakeFixed := hInv.wakeFixed
        awaitingZeroWrites := by intro h; cases h
        stopNoopZeroWrites := by intro _; exact hw }
  | readbackFresh rb hWait hFresh =>
    refine
      { wakeFixed := hInv.wakeFixed
        awaitingZeroWrites := by intro h; cases h
        stopNoopZeroWrites := by intro h; cases h }
  | brokerWriteStep hExec =>
    refine
      { wakeFixed := hInv.wakeFixed
        awaitingZeroWrites := by
          intro h
          rw [hExec] at h
          cases h
        stopNoopZeroWrites := by
          intro h
          rw [hExec] at h
          cases h }
  | svcWriteStep hExec =>
    refine
      { wakeFixed := hInv.wakeFixed
        awaitingZeroWrites := by
          intro h
          rw [hExec] at h
          cases h
        stopNoopZeroWrites := by
          intro h
          rw [hExec] at h
          cases h }

theorem handlerInv_reachable {g : Nat} {s : HandlerState}
    (h : HandlerReachable g s) : HandlerInv g s := by
  induction h with
  | init => exact handlerInv_init g
  | step _ hStep ih => exact handlerInv_step ih hStep

theorem stopNoop_no_step (s : HandlerState) (hPhase : s.phase = .stopNoop) :
    ∀ a s', ¬ HandlerStep s a s' := by
  intro a s' hStep
  cases hStep with
  | readbackStale rb hWait hStale =>
    rw [hPhase] at hWait
    cases hWait
  | readbackFresh rb hWait hFresh =>
    rw [hPhase] at hWait
    cases hWait
  | brokerWriteStep hExec =>
    rw [hPhase] at hExec
    cases hExec
  | svcWriteStep hExec =>
    rw [hPhase] at hExec
    cases hExec

theorem stale_readback_zero_side_effects {g : Nat} {s : HandlerState}
    (hReach : HandlerReachable g s) {rb : SvcReadback} {s' : HandlerState}
    (hStep : HandlerStep s (.readback rb) s')
    (hStale : staleReadback g rb) :
    s'.phase = .stopNoop ∧ s'.brokerWrites = 0 ∧ s'.svcWrites = 0 ∧
      ∀ a s'', ¬ HandlerStep s' a s'' := by
  have hInv := handlerInv_reachable hReach
  cases hStep with
  | readbackStale rb0 hWait hStale0 =>
    have hw := hInv.awaitingZeroWrites hWait
    refine ⟨rfl, hw.1, hw.2, stopNoop_no_step _ rfl⟩
  | readbackFresh rb0 hWait hFresh0 =>
    have hs : s.wakeGeneration = g := hInv.wakeFixed
    rw [← hs] at hStale
    exact absurd hStale hFresh0

theorem terminal_readback_stops_noop {g : Nat} {s : HandlerState}
    (hReach : HandlerReachable g s) {rb : SvcReadback} {s' : HandlerState}
    (hStep : HandlerStep s (.readback rb) s')
    (hTerminal : rb.status = .recovered ∨ rb.status = .terminal) :
    s'.phase = .stopNoop ∧ s'.brokerWrites = 0 ∧ s'.svcWrites = 0 := by
  have hStale : staleReadback g rb := by
    rcases hTerminal with h | h
    · left; rw [h]; decide
    · left; rw [h]; decide
  have h := stale_readback_zero_side_effects hReach hStep hStale
  exact ⟨h.1, h.2.1, h.2.2.1⟩

theorem newer_generation_readback_stops_noop {g : Nat} {s : HandlerState}
    (hReach : HandlerReachable g s) {rb : SvcReadback} {s' : HandlerState}
    (hStep : HandlerStep s (.readback rb) s')
    (hNewer : rb.generation > g) :
    s'.phase = .stopNoop ∧ s'.brokerWrites = 0 ∧ s'.svcWrites = 0 := by
  have hStale : staleReadback g rb := Or.inr hNewer
  have h := stale_readback_zero_side_effects hReach hStep hStale
  exact ⟨h.1, h.2.1, h.2.2.1⟩

theorem fresh_active_readback_can_execute (g gen : Nat) (hle : gen ≤ g) :
    ∃ s' : HandlerState,
      HandlerReachable g (initHandler g) ∧
      HandlerStep (initHandler g) (.readback { status := .active, generation := gen }) s' ∧
      s'.phase = .executing := by
  let rb : SvcReadback := { status := .active, generation := gen }
  have hFresh : ¬ staleReadback g rb := by
    intro h
    rcases h with hne | hgt
    · exact hne rfl
    · dsimp [rb] at hgt
      omega
  exact ⟨_, HandlerReachable.init, HandlerStep.readbackFresh (initHandler g) rb rfl hFresh, rfl⟩

/-! ## CTR-WTE-003: execution-unrunnable fast feedback bounded retry and 409 stop -/

inductive UnrunnableError where
  | agentNotFound
  | agentDisabled
  deriving DecidableEq, Repr

structure UnrunnableReport where
  workflowInstanceId : Nat
  nodeVisitId : Nat
  targetAgentId : Nat
  errorCode : UnrunnableError
  deriving DecidableEq, Repr

structure UnrunnableKey where
  workflowInstanceId : Nat
  nodeVisitId : Nat
  targetAgentId : Nat
  errorCode : UnrunnableError
  deriving DecidableEq, Repr

/-- Deterministic idempotency key binding instance, visit, target and error code. -/
def idempotencyKeyOf (r : UnrunnableReport) : UnrunnableKey :=
  { workflowInstanceId := r.workflowInstanceId
    nodeVisitId := r.nodeVisitId
    targetAgentId := r.targetAgentId
    errorCode := r.errorCode }

theorem idempotency_key_deterministic (r1 r2 : UnrunnableReport)
    (hInst : r1.workflowInstanceId = r2.workflowInstanceId)
    (hVisit : r1.nodeVisitId = r2.nodeVisitId)
    (hTarget : r1.targetAgentId = r2.targetAgentId)
    (hCode : r1.errorCode = r2.errorCode) :
    idempotencyKeyOf r1 = idempotencyKeyOf r2 := by
  simp [idempotencyKeyOf, hInst, hVisit, hTarget, hCode]

theorem idempotency_key_binds_fields (r : UnrunnableReport) :
    (idempotencyKeyOf r).workflowInstanceId = r.workflowInstanceId ∧
    (idempotencyKeyOf r).nodeVisitId = r.nodeVisitId ∧
    (idempotencyKeyOf r).targetAgentId = r.targetAgentId ∧
    (idempotencyKeyOf r).errorCode = r.errorCode := by
  simp [idempotencyKeyOf]

theorem idempotency_key_injective {a b : UnrunnableReport}
    (h : idempotencyKeyOf a = idempotencyKeyOf b) : a = b := by
  cases a with
  | mk aInst aVisit aTarget aCode =>
    cases b with
    | mk bInst bVisit bTarget bCode =>
      simp only [idempotencyKeyOf, UnrunnableKey.mk.injEq] at h
      rcases h with ⟨hInst, hVisit, hTarget, hCode⟩
      rw [hInst, hVisit, hTarget, hCode]

def maxUnrunnableAttempts : Nat := 3

inductive SvcReply where
  | ok
  | conflict
  | retryable
  deriving DecidableEq, Repr

structure FeedbackState where
  key : UnrunnableKey
  attempts : Nat
  stopped : Bool
  lastReply : Option SvcReply
  deriving DecidableEq, Repr

def initFeedback (r : UnrunnableReport) : FeedbackState :=
  { key := idempotencyKeyOf r, attempts := 0, stopped := false, lastReply := none }

def nextFeedback (s : FeedbackState) (reply : SvcReply) : FeedbackState :=
  match reply with
  | .ok => { s with attempts := s.attempts + 1, stopped := true, lastReply := some .ok }
  | .conflict =>
      { s with attempts := s.attempts + 1, stopped := true, lastReply := some .conflict }
  | .retryable =>
      if s.attempts + 1 ≥ maxUnrunnableAttempts then
        { s with attempts := s.attempts + 1, stopped := true, lastReply := some .retryable }
      else
        { s with attempts := s.attempts + 1, stopped := false, lastReply := some .retryable }

inductive FeedbackStep : FeedbackState → UnrunnableReport → SvcReply → FeedbackState → Prop where
  | attempt (s : FeedbackState) (r : UnrunnableReport) (reply : SvcReply)
      (hKey : idempotencyKeyOf r = s.key)
      (hActive : s.stopped = false)
      (hBelow : s.attempts < maxUnrunnableAttempts) :
      FeedbackStep s r reply (nextFeedback s reply)

inductive FeedbackReachable (r : UnrunnableReport) : FeedbackState → Prop where
  | init : FeedbackReachable r (initFeedback r)
  | step {s s' : FeedbackState} {reply : SvcReply} :
      FeedbackReachable r s → FeedbackStep s r reply s' → FeedbackReachable r s'

structure FeedbackInv (r : UnrunnableReport) (s : FeedbackState) : Prop where
  keyFixed : s.key = idempotencyKeyOf r
  attemptsBound : s.attempts ≤ maxUnrunnableAttempts
  atLimitStopped : s.attempts = maxUnrunnableAttempts → s.stopped = true

theorem feedbackInv_init (r : UnrunnableReport) : FeedbackInv r (initFeedback r) := by
  refine
    { keyFixed := rfl
      attemptsBound := by simp [initFeedback, maxUnrunnableAttempts]
      atLimitStopped := by simp [initFeedback, maxUnrunnableAttempts] }

theorem feedback_next_key (s : FeedbackState) (reply : SvcReply) :
    (nextFeedback s reply).key = s.key := by
  cases reply with
  | ok => rfl
  | conflict => rfl
  | retryable =>
    simp only [nextFeedback]
    split <;> rfl

theorem feedbackInv_step {r : UnrunnableReport} {s s' : FeedbackState} {reply : SvcReply}
    (hInv : FeedbackInv r s) (hStep : FeedbackStep s r reply s') :
    FeedbackInv r s' := by
  cases hStep with
  | attempt hKey hActive hBelow =>
    have hKeyNext : (nextFeedback s reply).key = s.key := feedback_next_key s reply
    refine
      { keyFixed := by rw [hKeyNext, hInv.keyFixed]
        attemptsBound := ?_
        atLimitStopped := ?_ }
    · cases reply with
      | ok =>
          simp [nextFeedback, maxUnrunnableAttempts] at hBelow ⊢
          omega
      | conflict =>
          simp [nextFeedback, maxUnrunnableAttempts] at hBelow ⊢
          omega
      | retryable =>
          simp only [nextFeedback]
          split
          · rename_i hGe
            simp [maxUnrunnableAttempts] at hBelow hGe ⊢
            omega
          · simp [maxUnrunnableAttempts] at hBelow ⊢
            omega
    · intro hLimit
      cases reply with
      | ok => simp [nextFeedback]
      | conflict => simp [nextFeedback]
      | retryable =>
          simp only [nextFeedback]
          split
          · rfl
          · rename_i hNot
            exfalso
            have hlim : s.attempts + 1 = maxUnrunnableAttempts := by
              simpa [nextFeedback, hNot] using hLimit
            exact hNot (by omega)

theorem feedbackInv_reachable {r : UnrunnableReport} {s : FeedbackState}
    (h : FeedbackReachable r s) : FeedbackInv r s := by
  induction h with
  | init => exact feedbackInv_init r
  | step _ hStep ih => exact feedbackInv_step ih hStep

theorem feedback_attempts_bounded {r : UnrunnableReport} {s : FeedbackState}
    (hReach : FeedbackReachable r s) :
    s.attempts ≤ maxUnrunnableAttempts :=
  (feedbackInv_reachable hReach).attemptsBound

theorem stopped_has_no_feedback_step {s : FeedbackState} (hStopped : s.stopped = true) :
    ∀ r reply s', ¬ FeedbackStep s r reply s' := by
  intro r reply s' hStep
  cases hStep with
  | attempt hKey hActive hBelow =>
    rw [hStopped] at hActive
    cases hActive

theorem conflict_stops_immediately {s s' : FeedbackState} {r : UnrunnableReport}
    (hStep : FeedbackStep s r .conflict s') :
    s'.stopped = true ∧ s'.lastReply = some .conflict ∧
      ∀ r' reply s'', ¬ FeedbackStep s' r' reply s'' := by
  cases hStep with
  | attempt hKey hActive hBelow =>
    refine ⟨?_, ?_, ?_⟩
    · simp [nextFeedback]
    · simp [nextFeedback]
    · apply stopped_has_no_feedback_step
      simp [nextFeedback]

theorem feedback_step_preserves_key {s s' : FeedbackState} {r : UnrunnableReport}
    {reply : SvcReply} (hStep : FeedbackStep s r reply s') :
    idempotencyKeyOf r = s.key ∧ s'.key = s.key := by
  cases hStep with
  | attempt hKey hActive hBelow =>
    exact ⟨hKey, feedback_next_key s reply⟩

theorem feedback_at_limit_stops {r : UnrunnableReport} {s : FeedbackState}
    (hReach : FeedbackReachable r s)
    (hLimit : s.attempts = maxUnrunnableAttempts) :
    s.stopped = true ∧ ∀ r' reply s', ¬ FeedbackStep s r' reply s' := by
  have hStopped := (feedbackInv_reachable hReach).atLimitStopped hLimit
  exact ⟨hStopped, stopped_has_no_feedback_step hStopped⟩

theorem conflict_after_retry_terminates (r : UnrunnableReport) :
    ∃ s1 s2 : FeedbackState,
      FeedbackReachable r s1 ∧
      FeedbackStep (initFeedback r) r .retryable s1 ∧
      FeedbackStep s1 r .conflict s2 ∧
      s2.attempts = 2 ∧ s2.stopped = true ∧
      (∀ r' reply s3, ¬ FeedbackStep s2 r' reply s3) := by
  let s0 : FeedbackState := initFeedback r
  let s1 : FeedbackState := nextFeedback s0 .retryable
  let s2 : FeedbackState := nextFeedback s1 .conflict
  have hStep1 : FeedbackStep s0 r .retryable s1 :=
    FeedbackStep.attempt s0 r .retryable rfl rfl
      (by simp [s0, initFeedback, maxUnrunnableAttempts])
  have hActive1 : s1.stopped = false := by
    simp [s1, s0, initFeedback, nextFeedback, maxUnrunnableAttempts]
  have hBelow1 : s1.attempts < maxUnrunnableAttempts := by
    simp [s1, s0, initFeedback, nextFeedback, maxUnrunnableAttempts]
  have hStep2 : FeedbackStep s1 r .conflict s2 :=
    FeedbackStep.attempt s1 r .conflict rfl hActive1 hBelow1
  have hReach : FeedbackReachable r s1 :=
    FeedbackReachable.step FeedbackReachable.init hStep1
  have hAttempts2 : s2.attempts = 2 := by
    simp [s2, s1, s0, initFeedback, nextFeedback, maxUnrunnableAttempts]
  have hStopped2 : s2.stopped = true := by
    simp [s2, nextFeedback]
  have hNoMore : ∀ r' reply s3, ¬ FeedbackStep s2 r' reply s3 :=
    stopped_has_no_feedback_step hStopped2
  exact ⟨s1, s2, hReach, hStep1, hStep2, hAttempts2, hStopped2, hNoMore⟩

/-! ## CTR-WTE-005: no HR full-scan polling job registration -/

inductive ScheduledJob where
  | executionKick
  | ownerAssistanceWake
  | ownerFollowup
  | hrEscalationWake
  | hrFullScanPoll
  deriving DecidableEq, Repr

structure JobRegistry where
  jobs : List ScheduledJob
  deriving DecidableEq, Repr

inductive RegistryStep : JobRegistry → ScheduledJob → JobRegistry → Prop where
  | registerEventDriven (r : JobRegistry) (job : ScheduledJob)
      (hAllowed : job ≠ .hrFullScanPoll) :
      RegistryStep r job { jobs := job :: r.jobs }

inductive RegistryReachable : JobRegistry → Prop where
  | init : RegistryReachable { jobs := [] }
  | step {r r' : JobRegistry} {job : ScheduledJob} :
      RegistryReachable r → RegistryStep r job r' → RegistryReachable r'

theorem registryInv_reachable {r : JobRegistry} (h : RegistryReachable r) :
    ScheduledJob.hrFullScanPoll ∉ r.jobs := by
  induction h with
  | init => simp
  | step _ hStep ih =>
    cases hStep with
    | registerEventDriven hAllowed =>
      simp only [JobRegistry.jobs, List.mem_cons]
      intro hmem
      rcases hmem with hEq | hmemOld
      · exact hAllowed hEq.symm
      · exact ih hmemOld

theorem hr_full_scan_poll_never_registered {r : JobRegistry}
    (h : RegistryReachable r) : ScheduledJob.hrFullScanPoll ∉ r.jobs :=
  registryInv_reachable h

/-! ## CTR-WTE-006: Feishu delivery authority separation -/

inductive WorkflowBusinessState where
  | unresolved
  | resolved
  deriving DecidableEq, Repr

inductive NotificationDelivery where
  | notSent
  | delivered
  | failed
  deriving DecidableEq, Repr

def businessResolved : WorkflowBusinessState → Bool
  | .unresolved => false
  | .resolved => true

inductive SeparationAction where
  | deliverFeishu (result : NotificationDelivery)
  | svcReadback (authoritative : WorkflowBusinessState)
  deriving DecidableEq, Repr

structure SeparationState where
  svcAuthority : WorkflowBusinessState
  notification : NotificationDelivery
  resolvedRecord : Bool
  deriving DecidableEq, Repr

def initSeparation : SeparationState :=
  { svcAuthority := .unresolved
    notification := .notSent
    resolvedRecord := false }

inductive SeparationStep : SeparationState → SeparationAction → SeparationState → Prop where
  | deliverFeishu (s : SeparationState) (result : NotificationDelivery)
      (hResult : result = .delivered ∨ result = .failed) :
      SeparationStep s (.deliverFeishu result)
        { s with notification := result }

  | svcReadback (s : SeparationState) (authoritative : WorkflowBusinessState) :
      SeparationStep s (.svcReadback authoritative)
        { s with
          svcAuthority := authoritative
          resolvedRecord := businessResolved authoritative }

inductive SeparationReachable : SeparationState → Prop where
  | init : SeparationReachable initSeparation
  | step {s s' : SeparationState} {a : SeparationAction} :
      SeparationReachable s → SeparationStep s a s' → SeparationReachable s'

structure SeparationInv (s : SeparationState) : Prop where
  recordMatchesAuthority : s.resolvedRecord = businessResolved s.svcAuthority

theorem separationInv_init : SeparationInv initSeparation := by
  refine ⟨?_⟩
  rfl

theorem separationInv_step {s s' : SeparationState} {a : SeparationAction}
    (hInv : SeparationInv s) (hStep : SeparationStep s a s') :
    SeparationInv s' := by
  cases hStep with
  | deliverFeishu result _hResult =>
    exact ⟨hInv.recordMatchesAuthority⟩
  | svcReadback authoritative =>
    exact ⟨rfl⟩

theorem separationInv_reachable {s : SeparationState}
    (h : SeparationReachable s) : SeparationInv s := by
  induction h with
  | init => exact separationInv_init
  | step _ hStep ih => exact separationInv_step ih hStep

theorem feishu_delivery_preserves_svc_authority
    {s s' : SeparationState} {result : NotificationDelivery}
    (hStep : SeparationStep s (.deliverFeishu result) s') :
    s'.svcAuthority = s.svcAuthority ∧ s'.resolvedRecord = s.resolvedRecord := by
  cases hStep with
  | deliverFeishu result0 hResult => exact ⟨rfl, rfl⟩

theorem feishu_delivered_not_resolution {s s' : SeparationState}
    (hReach : SeparationReachable s)
    (hStep : SeparationStep s (.deliverFeishu .delivered) s')
    (hUnresolved : s.svcAuthority = .unresolved) :
    s'.svcAuthority = .unresolved ∧ s'.resolvedRecord = false := by
  have hPres := feishu_delivery_preserves_svc_authority hStep
  have hInv := separationInv_reachable hReach
  refine ⟨hPres.1.trans hUnresolved, ?_⟩
  rw [hPres.2, hInv.recordMatchesAuthority, hUnresolved]
  rfl

theorem feishu_delivery_never_overrides_readback {s s' : SeparationState}
    (hReach : SeparationReachable s) {result : NotificationDelivery}
    (hStep : SeparationStep s (.deliverFeishu result) s')
    (hResolved : s.svcAuthority = .resolved) :
    s'.svcAuthority = .resolved ∧ s'.resolvedRecord = true := by
  have hPres := feishu_delivery_preserves_svc_authority hStep
  have hInv := separationInv_reachable hReach
  refine ⟨hPres.1.trans hResolved, ?_⟩
  rw [hPres.2, hInv.recordMatchesAuthority, hResolved]
  rfl

theorem svc_readback_sets_authority {s s' : SeparationState}
    {authoritative : WorkflowBusinessState}
    (hStep : SeparationStep s (.svcReadback authoritative) s') :
    s'.svcAuthority = authoritative ∧
      s'.resolvedRecord = businessResolved authoritative := by
  cases hStep with
  | svcReadback authoritative0 => exact ⟨rfl, rfl⟩

end DshAgentCore.HrEscalationFence
