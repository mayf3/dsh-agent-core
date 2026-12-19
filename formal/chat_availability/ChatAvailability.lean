import Std

/-!
# Chat Availability, Non-Interference & Total Load Compatibility Model

Contract: AGENT_CORE_CHAT_AVAILABILITY_V1
Implementation context:
- `packages/agent-router/src/reconciliation/admin-abandonment.js`
- `packages/agent-router/src/reconciliation/durable-file.js`
- `packages/agent-router/src/reconciliation/store.js`
- `packages/agent-router/src/reconciliation/admission.js`
- `packages/agent-router/src/ingress-delivery.js`
- `packages/agent-router/src/process-registry.js`

This module formally proves four liveness and availability invariants that
prevent safety fences, capacity caps, or transient storage failures from
silently deadlocking interactive human chat:

1. **Total Load Compatibility**: Any structurally valid legacy durable store
   (including stores whose abandonment declaration count or runtime epoch count
   exceeds newly tightened ceilings) loads with `startupBlocked = false` and
   deterministically compacts runtime epochs to the cap.
2. **Auxiliary Fault Store Isolation**: Corruption or unavailability of the
   auxiliary `.faults.json` cache degrades fault observability only and never
   blocks business or chat admission.
3. **Interactive Chat Non-Interference**: Background `managedTx` fences
   (`outcome_unknown` from workflow, scheduler, or inter-agent turns) block
   further `managedTx` dispatches while never blocking `interactiveChat`.
4. **No Absorbing Transient Failure & Bounded REAP Liveness**: Transient
   durable-write errors recover in one healthy probe step (never permanent
   deadlock), and wedged `REAP` lifecycle slots release once `reapElapsed >=
   maxReapWait`, ensuring bounded chat progress.
-/

set_option warningAsError true

namespace ChatAvailability

inductive TrafficPlane where
  | interactiveChat
  | managedTx
  deriving DecidableEq, Repr

inductive StoreStatus where
  | ready
  | degradedWrite
  | startupBlocked
  deriving DecidableEq, Repr

inductive SlotState where
  | empty
  | startup
  | ready
  | reap
  deriving DecidableEq, Repr

inductive AdmissionOutcome where
  | allow
  | rejectStartupBlocked
  | rejectFenced
  | rejectReaping
  deriving DecidableEq, Repr

structure LegacyDiskState where
  structurallyValid : Bool
  abandonmentCount : Nat
  runtimeEpochCount : Nat
  liveRecordEpochCount : Nat
  faultFileCorrupt : Bool
  deriving DecidableEq, Repr

structure LoadedStore where
  status : StoreStatus
  loadedAbandonments : Nat
  compactedEpochs : Nat
  faultStoreDegraded : Bool
  deriving DecidableEq, Repr

def loadDurableStore (maxEpochs : Nat) (disk : LegacyDiskState) : LoadedStore :=
  if !disk.structurallyValid then
    { status := .startupBlocked
      loadedAbandonments := 0
      compactedEpochs := 0
      faultStoreDegraded := disk.faultFileCorrupt }
  else
    let keptEpochs :=
      if disk.runtimeEpochCount ≤ maxEpochs then disk.runtimeEpochCount
      else max maxEpochs disk.liveRecordEpochCount
    { status := .ready
      loadedAbandonments := disk.abandonmentCount
      compactedEpochs := keptEpochs
      faultStoreDegraded := disk.faultFileCorrupt }

structure RouterState where
  storeStatus : StoreStatus
  faultStoreDegraded : Bool
  managedTxFenced : Bool
  interactiveChatFenced : Bool
  slotState : SlotState
  reapElapsed : Nat
  maxReapWait : Nat
  deriving DecidableEq, Repr

def normalizeSlot (s : RouterState) : SlotState :=
  match s.slotState with
  | .reap => if s.reapElapsed ≥ s.maxReapWait then .empty else .reap
  | other => other

def evaluateAdmission (s : RouterState) (plane : TrafficPlane) : AdmissionOutcome :=
  match s.storeStatus with
  | .startupBlocked => .rejectStartupBlocked
  | .degradedWrite =>
      match plane with
      | .interactiveChat =>
          if s.interactiveChatFenced then .rejectFenced
          else if normalizeSlot s = .reap then .rejectReaping
          else .allow
      | .managedTx => .rejectStartupBlocked
  | .ready =>
      match plane with
      | .interactiveChat =>
          if s.interactiveChatFenced then .rejectFenced
          else if normalizeSlot s = .reap then .rejectReaping
          else .allow
      | .managedTx =>
          if s.managedTxFenced || s.interactiveChatFenced then .rejectFenced
          else if normalizeSlot s = .reap then .rejectReaping
          else .allow

def onTransientWriteFailure (s : RouterState) : RouterState :=
  match s.storeStatus with
  | .startupBlocked => s
  | .ready | .degradedWrite => { s with storeStatus := .degradedWrite }

def tryRecoverWrite (s : RouterState) (diskHealthy : Bool) : RouterState :=
  match s.storeStatus with
  | .degradedWrite => if diskHealthy then { s with storeStatus := .ready } else s
  | other => { s with storeStatus := other }

def tickReap (s : RouterState) (delta : Nat) : RouterState :=
  let next := { s with reapElapsed := s.reapElapsed + delta }
  { next with slotState := normalizeSlot next }

def rotateHistory (currentBytes capBytes archiveChunk : Nat) : Nat :=
  if currentBytes ≤ capBytes then currentBytes
  else if archiveChunk > 0 then min capBytes (currentBytes % capBytes)
  else capBytes

def evaluatePipeline (s : RouterState) (plane : TrafficPlane) : AdmissionOutcome :=
  let g1 := evaluateAdmission s plane
  if g1 ≠ .allow then g1
  else
    let g2 := evaluateAdmission s plane
    if g2 ≠ .allow then g2
    else
      let g3 := evaluateAdmission s plane
      if g3 ≠ .allow then g3
      else evaluateAdmission s plane

inductive LockFileState where
  | absent
  | activeOwner
  | corrupt (ageMs : Nat)
  deriving DecidableEq, Repr

inductive LockAcquireOutcome where
  | acquired
  | unavailable
  deriving DecidableEq, Repr

def acquirePrivateLock (lockState : LockFileState) (staleLockMs : Nat) : LockAcquireOutcome :=
  match lockState with
  | .absent => .acquired
  | .activeOwner => .unavailable
  | .corrupt ageMs => if ageMs ≥ staleLockMs then .acquired else .unavailable

inductive PrepFailureKind where
  | protocol
  | timeout
  | transportUnhealthy
  | unavailable
  | exited
  | inputFrozen
  | stdinWriteFailed
  | stdinNotWritable
  | draining
  | notReady
  | businessRejection
  deriving DecidableEq, Repr

def isRecoverablePrepFailure (kind : PrepFailureKind) : Bool :=
  match kind with
  | .businessRejection => false
  | _ => true

def shouldRetryPreparation (kind : PrepFailureKind) (retriesUsed maxRetries : Nat) : Bool :=
  isRecoverablePrepFailure kind && decide (retriesUsed < maxRetries)

inductive ProcessRunState where
  | spawning
  | ready
  | draining
  | exited
  deriving DecidableEq, Repr

inductive QueueDecision where
  | dispatch
  | rejectFenced
  | rejectNotReady
  deriving DecidableEq, Repr

def drainQueueDecision (state : ProcessRunState) (managedTxFenced interactiveChatFenced : Bool)
    (plane : TrafficPlane) : QueueDecision :=
  if state ≠ .ready then .rejectNotReady
  else
    match plane with
    | .interactiveChat => if interactiveChatFenced then .rejectFenced else .dispatch
    | .managedTx => if managedTxFenced || interactiveChatFenced then .rejectFenced else .dispatch

-- ============================================================================
-- Theorems
-- ============================================================================

theorem valid_legacy_store_never_blocks_startup (maxEpochs : Nat) (disk : LegacyDiskState)
    (hvalid : disk.structurallyValid = true) :
    (loadDurableStore maxEpochs disk).status = .ready := by
  simp [loadDurableStore, hvalid]

theorem oversized_abandonment_registry_loads_without_block
    (maxEpochs abandonments epochs liveEpochs : Nat) (faultCorrupt : Bool)
    (hbig : abandonments > 32) :
    let disk : LegacyDiskState := ⟨true, abandonments, epochs, liveEpochs, faultCorrupt⟩
    (loadDurableStore maxEpochs disk).status = .ready ∧
    (loadDurableStore maxEpochs disk).loadedAbandonments = abandonments := by
  have _ := hbig
  simp [loadDurableStore]

theorem oversized_runtime_epochs_compact_on_load
    (maxEpochs abandonments epochs liveEpochs : Nat) (faultCorrupt : Bool)
    (hlive : liveEpochs ≤ maxEpochs) :
    let disk : LegacyDiskState := ⟨true, abandonments, epochs, liveEpochs, faultCorrupt⟩
    (loadDurableStore maxEpochs disk).status = .ready ∧
    (loadDurableStore maxEpochs disk).compactedEpochs ≤ maxEpochs := by
  simp only [loadDurableStore, Bool.not_true, Bool.false_eq_true, ↓reduceIte, true_and]
  split
  · omega
  · omega

theorem corrupt_fault_store_never_blocks_valid_load (maxEpochs : Nat) (disk : LegacyDiskState)
    (hvalid : disk.structurallyValid = true) (hcorrupt : disk.faultFileCorrupt = true) :
    (loadDurableStore maxEpochs disk).status = .ready ∧
    (loadDurableStore maxEpochs disk).faultStoreDegraded = true := by
  simp [loadDurableStore, hvalid, hcorrupt]

theorem invalid_store_still_fails_closed (maxEpochs : Nat) (disk : LegacyDiskState)
    (hinvalid : disk.structurallyValid = false) :
    (loadDurableStore maxEpochs disk).status = .startupBlocked := by
  simp [loadDurableStore, hinvalid]

theorem managed_tx_fence_never_blocks_interactive_chat (s : RouterState)
    (hnotblocked : s.storeStatus ≠ .startupBlocked)
    (hchatUnfenced : s.interactiveChatFenced = false)
    (hnotReap : normalizeSlot s ≠ .reap) :
    evaluateAdmission { s with managedTxFenced := true } .interactiveChat = .allow := by
  have hslot : normalizeSlot { s with managedTxFenced := true } = normalizeSlot s := by
    simp [normalizeSlot]
  unfold evaluateAdmission
  simp only [hslot]
  cases hst : s.storeStatus with
  | startupBlocked => exact absurd hst hnotblocked
  | degradedWrite => simp [hst, hchatUnfenced, hnotReap]
  | ready => simp [hst, hchatUnfenced, hnotReap]

theorem managed_tx_fence_still_blocks_managed_tx (s : RouterState)
    (hready : s.storeStatus = .ready) :
    evaluateAdmission { s with managedTxFenced := true } .managedTx = .rejectFenced := by
  simp [evaluateAdmission, hready]

theorem fault_store_degradation_never_blocks_interactive_chat (s : RouterState)
    (hnotblocked : s.storeStatus ≠ .startupBlocked)
    (hchatUnfenced : s.interactiveChatFenced = false)
    (hnotReap : normalizeSlot s ≠ .reap) :
    evaluateAdmission { s with faultStoreDegraded := true } .interactiveChat = .allow := by
  have hslot : normalizeSlot { s with faultStoreDegraded := true } = normalizeSlot s := by
    simp [normalizeSlot]
  unfold evaluateAdmission
  simp only [hslot]
  cases hst : s.storeStatus with
  | startupBlocked => exact absurd hst hnotblocked
  | degradedWrite => simp [hst, hchatUnfenced, hnotReap]
  | ready => simp [hst, hchatUnfenced, hnotReap]

theorem transient_write_failure_recovers_on_healthy_disk (s : RouterState)
    (hready : s.storeStatus = .ready) :
    (tryRecoverWrite (onTransientWriteFailure s) true).storeStatus = .ready := by
  simp [onTransientWriteFailure, tryRecoverWrite, hready]

theorem transient_write_failure_keeps_interactive_chat_alive (s : RouterState)
    (hready : s.storeStatus = .ready)
    (hchatUnfenced : s.interactiveChatFenced = false)
    (hnotReap : normalizeSlot s ≠ .reap) :
    evaluateAdmission (onTransientWriteFailure s) .interactiveChat = .allow := by
  have hslot : normalizeSlot (onTransientWriteFailure s) = normalizeSlot s := by
    simp [onTransientWriteFailure, hready, normalizeSlot]
  unfold evaluateAdmission
  simp only [hslot]
  simp [onTransientWriteFailure, hready, hchatUnfenced, hnotReap]

theorem reap_slot_releases_within_bounded_wait (s : RouterState)
    (hreap : s.slotState = .reap) :
    (tickReap s s.maxReapWait).slotState = .empty := by
  simp [tickReap, normalizeSlot, hreap]

theorem reap_recovery_restores_interactive_chat_admission (s : RouterState)
    (hnotblocked : s.storeStatus ≠ .startupBlocked)
    (hchatUnfenced : s.interactiveChatFenced = false)
    (hreap : s.slotState = .reap) :
    evaluateAdmission (tickReap s s.maxReapWait) .interactiveChat = .allow := by
  have hslot : (tickReap s s.maxReapWait).slotState = .empty :=
    reap_slot_releases_within_bounded_wait s hreap
  cases hst : s.storeStatus with
  | startupBlocked => exact absurd hst hnotblocked
  | degradedWrite =>
      simp [evaluateAdmission, tickReap, normalizeSlot, hst, hchatUnfenced, hreap]
  | ready =>
      simp [evaluateAdmission, tickReap, normalizeSlot, hst, hchatUnfenced, hreap]

theorem history_rotation_stays_within_cap (currentBytes capBytes archiveChunk : Nat) :
    rotateHistory currentBytes capBytes archiveChunk ≤ capBytes := by
  unfold rotateHistory
  split
  · assumption
  · split
    · exact Nat.min_le_left _ _
    · exact Nat.le_refl _

theorem multi_layer_chat_pipeline_non_interference (s : RouterState)
    (hready : s.storeStatus = .ready)
    (hchatUnfenced : s.interactiveChatFenced = false)
    (hnotReap : normalizeSlot s ≠ .reap) :
    evaluatePipeline { s with managedTxFenced := true } .interactiveChat = .allow ∧
    evaluatePipeline { s with managedTxFenced := true } .managedTx = .rejectFenced := by
  have hnotblocked : s.storeStatus ≠ .startupBlocked := by
    rw [hready]
    decide
  have hchat : evaluateAdmission { s with managedTxFenced := true } .interactiveChat = .allow :=
    managed_tx_fence_never_blocks_interactive_chat s hnotblocked hchatUnfenced hnotReap
  have hmtx : evaluateAdmission { s with managedTxFenced := true } .managedTx = .rejectFenced :=
    managed_tx_fence_still_blocks_managed_tx s hready
  simp [evaluatePipeline, hchat, hmtx]

theorem corrupt_lock_recovers_after_stale_threshold (ageMs staleLockMs : Nat)
    (hstale : ageMs ≥ staleLockMs) :
    acquirePrivateLock (.corrupt ageMs) staleLockMs = .acquired := by
  simp [acquirePrivateLock, hstale]

theorem fresh_corrupt_lock_fails_closed (ageMs staleLockMs : Nat)
    (hfresh : ageMs < staleLockMs) :
    acquirePrivateLock (.corrupt ageMs) staleLockMs = .unavailable := by
  have hnot : ¬(ageMs ≥ staleLockMs) := by omega
  simp [acquirePrivateLock, hnot]

theorem prepare_stdin_write_epipe_retries_within_budget (retriesUsed maxRetries : Nat)
    (hbudget : retriesUsed < maxRetries) :
    shouldRetryPreparation .stdinWriteFailed retriesUsed maxRetries = true := by
  simp [shouldRetryPreparation, isRecoverablePrepFailure, hbudget]

theorem prepare_any_transport_or_pipe_failure_retries_within_budget
    (kind : PrepFailureKind) (retriesUsed maxRetries : Nat)
    (hnotBiz : kind ≠ .businessRejection) (hbudget : retriesUsed < maxRetries) :
    shouldRetryPreparation kind retriesUsed maxRetries = true := by
  cases kind with
  | businessRejection => exact absurd rfl hnotBiz
  | protocol | timeout | transportUnhealthy | unavailable | exited
  | inputFrozen | stdinWriteFailed | stdinNotWritable | draining | notReady =>
      simp [shouldRetryPreparation, isRecoverablePrepFailure, hbudget]

theorem prepare_business_rejection_never_retries (retriesUsed maxRetries : Nat) :
    shouldRetryPreparation .businessRejection retriesUsed maxRetries = false := by
  simp [shouldRetryPreparation, isRecoverablePrepFailure]

theorem in_process_queue_admits_interactive_chat_under_managed_tx_fence
    (managedTxFenced : Bool) :
    drainQueueDecision .ready managedTxFenced false .interactiveChat = .dispatch ∧
    drainQueueDecision .ready true false .managedTx = .rejectFenced := by
  simp [drainQueueDecision]

theorem in_process_queue_rejects_when_not_ready
    (state : ProcessRunState) (managedTxFenced interactiveChatFenced : Bool) (plane : TrafficPlane)
    (hnotReady : state ≠ .ready) :
    drainQueueDecision state managedTxFenced interactiveChatFenced plane = .rejectNotReady := by
  simp [drainQueueDecision, hnotReady]

end ChatAvailability
