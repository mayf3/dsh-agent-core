/**
 * @agent-core/agent-router/src/process/turn-execution.js — one tracked
 * prompt execution (C-010..C-016) and the bounded turn admission queue
 * (C-013) of the per-agent DSH process client.
 *
 * TurnExecution is the matcher-side execution record: it incrementally
 * attributes events (by watermark + exact sessionId + receipt messageId +
 * exact turn number), captures the final assistant output as a UTF-8-safe
 * incremental tail and drives the settle-once outcome machine.
 *
 * `turnExecutionMethods` compose onto AgentProcess.prototype
 * (agent-process.js): turn()/deliver() admission, the bounded queue and the
 * prompt write / terminal wait / caller-error settlement paths.
 */

import { envelopeCarrier, fencedRejection, monotonicNowMs, promptFenceError } from './state-machine.js'
import { redactSensitiveText } from './provider-errors.js'
import { PROCESS_EVIDENCE_CAPS } from './evidence-buffer.js'
import { promptWrite } from './prompt-write.js'
import { DELIVERY_COMPLETION } from './delivery-resilience.js'
import { scheduledCommandBinder, scheduledReceiptDeadline } from './scheduler-receipt.js'

export class TurnExecution {
  constructor({ handle, sessionId, mode, watermarkSeq, startMono, hardDeadlineAt, deadlines, bindingContext }) {
    this.handle = handle
    this.sessionId = sessionId
    this.mode = mode // 'turn' | 'deliver'
    this.watermarkSeq = watermarkSeq
    this.lastFedSeq = watermarkSeq
    this.startMono = startMono
    this.hardDeadlineAt = hardDeadlineAt
    this.deadlines = deadlines
    this.bindingContext = bindingContext
    this.phase = 'queued'
    // Deadlines: prompt receipt + turn terminal, both anchored immediately
    // before the prompt write (C-001 / §5.1 table).
    this.promptReceiptDeadlineMono = startMono + deadlines.promptReceiptTimeoutMs
    this.turnDeadlineMono = startMono + deadlines.turnTimeoutMs
    this.promptRequestId = null
    this.receiptMessageId = null
    this.promptReceipt = 'unknown' // unknown | accepted | proven_not_accepted
    this.receiptSeen = false
    this.receiptMessageSeen = false
    this.currentTurnNumber = undefined
    this.terminalEvent = null
    this.terminalReason = null
    this.terminalObservationSeq = null
    this.idleObservationSeq = null
    this.turnStartObservationSeq = null
    this.laterTurnStartSeen = false
    this.streamGapSeen = false
    this.assistantSegments = []
    this.assistantOriginalBytes = 0
    this.assistantTruncated = false
    this.unknownMarked = false
    this.unknownSource = null
    this.settled = false
    this.terminationEvidence = null
    this.deadlineTimer = undefined
    // The terminal deferred exists from construction: settlement may happen
    // synchronously DURING the prompt-receipt continuation (watermark
    // replay), before the turn caller arms its wait — a late-created
    // promise would silently drop that settlement.
    this.terminalPromise = new Promise((resolveTerminal, rejectTerminal) => {
      this.terminalResolve = resolveTerminal
      this.terminalReject = rejectTerminal
    })
    // Receipt-only (deliver) executions have no terminal waiter; a provider
    // failure settlement must never surface as an unhandled rejection.
    this.terminalPromise.catch(() => {})
    this.queueReleasePromise = new Promise((resolveQueueRelease) => {
      this.resolveQueueRelease = resolveQueueRelease
    })
    this.queueReleased = false
  }

  releaseQueueOwnership() {
    if (this.queueReleased) return
    this.queueReleased = true
    this.resolveQueueRelease()
  }

  /** The exact receipt correlation is proven once the bound messageId was
   *  observed as the session's user message inside the matched turn. */
  receiptCorrelated() {
    return this.receiptMessageSeen
  }

  /** BOUNDED rule 10: incremental UTF-8-safe tail capture — never buffers the full output. */
  appendAssistantText(text) {
    if (typeof text !== 'string' || text === '') return
    const bytes = Buffer.byteLength(text, 'utf8')
    this.assistantOriginalBytes += bytes
    this.assistantSegments.push({ text, bytes })
    let kept = this.assistantSegments.reduce((sum, segment) => sum + segment.bytes, 0)
    while (kept > PROCESS_EVIDENCE_CAPS.MAX_FINAL_ASSISTANT_OUTPUT_BYTES && this.assistantSegments.length > 1) {
      const dropped = this.assistantSegments.shift()
      kept -= dropped.bytes
      this.assistantTruncated = true
    }
    if (kept > PROCESS_EVIDENCE_CAPS.MAX_FINAL_ASSISTANT_OUTPUT_BYTES && this.assistantSegments.length === 1) {
      const buffer = Buffer.from(this.assistantSegments[0].text, 'utf8')
      let start = buffer.length - PROCESS_EVIDENCE_CAPS.MAX_FINAL_ASSISTANT_OUTPUT_BYTES
      while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1 // never split or exceed the byte cap
      this.assistantSegments[0] = { text: buffer.subarray(start).toString('utf8'), bytes: buffer.length - start }
      this.assistantTruncated = true
    }
  }

  finalAssistantText() {
    return this.assistantSegments.map(segment => segment.text).join('')
  }

  outputSnapshot() {
    return {
      text: this.finalAssistantText(),
      truncated: this.assistantTruncated,
      originalBytes: this.assistantOriginalBytes,
    }
  }

  hasOutput() {
    return this.assistantOriginalBytes > 0 || this.assistantSegments.length > 0
  }

  evidenceSnapshot() {
    return {
      eventWatermarkSeq: this.watermarkSeq,
      promptRequestId: this.promptRequestId,
      messageId: this.receiptMessageId,
      promptReceipt: this.promptReceipt,
      terminationEvidence: this.terminationEvidence,
      phase: this.phase,
    }
  }
}

export const turnExecutionMethods = {
  enqueuePromptExecution(mode, sessionId, text, opts, callerBoundMs) {
    return new Promise((resolve, reject) => {
      const promptBytes = Buffer.byteLength(String(text ?? ''), 'utf8')
      const preError = this.preAdmissionError(mode, sessionId, text, promptBytes, opts)
      if (preError !== null) {
        reject(preError)
        return
      }
      // B05 / C-013: every prompt-producing path shares this one bounded
      // admission queue. Receipt-only delivery may resolve its caller early,
      // but it retains queue ownership until terminal or outcome_unknown.
      if (this.turnQueueEntries.length >= PROCESS_EVIDENCE_CAPS.MAX_QUEUED_TURNS_PER_PROCESS
          || this.queuedPromptBytes + promptBytes > PROCESS_EVIDENCE_CAPS.MAX_QUEUED_PROMPT_BYTES_PER_PROCESS) {
        reject(envelopeCarrier('not_admitted', null, 'AGENT_PROCESS_QUEUE_CAP',
          `agent ${this.agentId}: queued prompt caps exceeded (${this.turnQueueEntries.length} entries / ${this.queuedPromptBytes}B)`))
        return
      }
      const entry = { mode, sessionId, text, opts, callerBoundMs, promptBytes, resolve, reject }
      if (opts?.nativeGoalContinuation && opts.admissionSignal) {
        const abort = () => {
          const index = this.turnQueueEntries.indexOf(entry)
          if (index < 0) return
          this.turnQueueEntries.splice(index, 1)
          this.queuedPromptBytes -= entry.promptBytes
          entry.detachAdmissionAbort?.()
          reject(envelopeCarrier('not_admitted', null, 'NATIVE_GOAL_ADMISSION_CANCELLED', 'native admission cancelled before write'))
        }
        opts.admissionSignal.addEventListener('abort', abort, { once: true })
        entry.detachAdmissionAbort = () => opts.admissionSignal.removeEventListener('abort', abort)
      }
      this.turnQueueEntries.push(entry)
      this.queuedPromptBytes += promptBytes
      this.drainTurnQueue()
    })
  },

  blockingUnknownFenceFor(opts) {
    if (this.activeUnknownFences.size === 0) return null
    if (opts?.trafficPlane === 'interactive_chat') {
      return [...this.activeUnknownFences.keys()].find(h => this.store.records?.get(h)?.trafficPlane !== 'managed_tx') ?? null
    }
    return this.activeUnknownFence?.handle ?? this.activeUnknownFences.keys().next().value ?? null
  },

  /** Pre-reservation admission gate (envelope not_admitted with handle=null). */
  preAdmissionError(mode, sessionId, text, promptBytes, opts) {
    if (this.deliveryTransportFailed) return envelopeCarrier('not_admitted', null,
      'AGENT_DELIVERY_TRANSPORT_UNHEALTHY', 'transport generation is quarantined')
    if (opts?.nativeGoalContinuation && (opts.admissionSignal?.aborted
        || (opts.admissionDeadlineMono !== undefined && monotonicNowMs() >= opts.admissionDeadlineMono))) {
      return envelopeCarrier('not_admitted', null, 'NATIVE_GOAL_ADMISSION_CANCELLED', 'native admission expired before write')
    }
    const planeOpts = opts?.trafficPlane === undefined ? undefined : { plane: opts.trafficPlane }
    const lineageError = promptFenceError(this.store, this.agentId, planeOpts)
    if (lineageError) return lineageError
    if (opts?.websiteControl && this.initializeEvidence?.websiteAdmission?.version !== 1) return envelopeCarrier('not_admitted',null,'WEBSITE_SOURCE_UNAVAILABLE','website source retention is unavailable')
    if (opts?.conversationSource && this.initializeEvidence?.conversationSource?.version !== 1) return envelopeCarrier('not_admitted',null,'CONVERSATION_SOURCE_UNAVAILABLE','source retention is unavailable')
    if (typeof sessionId !== 'string' || sessionId === '') {
      return envelopeCarrier('not_admitted', null, 'AGENT_PROCESS_INVALID_INPUT', 'sessionId must be a non-empty string')
    }
    if (typeof text !== 'string') {
      return envelopeCarrier('not_admitted', null, 'AGENT_PROCESS_INVALID_INPUT', 'prompt text must be a string')
    }
    if (promptBytes > PROCESS_EVIDENCE_CAPS.MAX_PROMPT_BYTES) {
      return envelopeCarrier('not_admitted', null, 'AGENT_PROCESS_PROMPT_TOO_LARGE',
        `prompt of ${promptBytes} bytes exceeds MAX_PROMPT_BYTES ${PROCESS_EVIDENCE_CAPS.MAX_PROMPT_BYTES} — rejected before queueing (input is never cached)`)
    }
    const blockingHandle = this.blockingUnknownFenceFor(opts)
    if (blockingHandle !== null) {
      return Object.assign(fencedRejection(blockingHandle), this.store.recoveryDiagnostic?.(blockingHandle) ?? {})
    }
    if (this.state !== 'READY') {
      return envelopeCarrier('not_admitted', null, this.state === 'DRAINING' || this.state === 'EXITED' ? 'AGENT_PROCESS_DRAINING' : 'AGENT_PROCESS_NOT_READY',
        `agent ${this.agentId} is ${this.state} — prompt admission rejected`)
    }
    return null
  },

  drainTurnQueue() {
    if (this.turnInFlight || this.turnQueueEntries.length === 0) return
    if (this.state !== 'READY') {
      this.rejectQueuedTurns('AGENT_PROCESS_TURN_FENCED', `admission blocked (state=${this.state})`, this.activeUnknownFence?.handle)
      return
    }
    while (this.turnQueueEntries.length > 0) {
      const entry = this.turnQueueEntries.shift()
      entry.detachAdmissionAbort?.()
      this.queuedPromptBytes -= entry.promptBytes
      const blockingHandle = this.blockingUnknownFenceFor(entry.opts)
      if (blockingHandle !== null) {
        entry.reject(envelopeCarrier('not_admitted', null, 'AGENT_PROCESS_TURN_FENCED',
          `agent ${this.agentId}: queued turn rejected (admission blocked (state=${this.state}))`, { fencedBy: blockingHandle }))
        continue
      }
      this.turnInFlight = true
      void this.runPromptExecution(entry).catch((cause) => {
        entry.reject(cause)
        this.auditBounded({ kind: 'prompt_execution_internal_failure', detail: String(cause?.message ?? cause) })
      }).finally(() => {
        this.turnInFlight = false
        this.drainTurnQueue()
      })
      return
    }
  },

  rejectQueuedTurns(code, detail, fenceHandle, predicate = null) {
    const remaining = []
    for (const entry of this.turnQueueEntries.splice(0)) {
      if (predicate !== null && !predicate(entry)) {
        remaining.push(entry)
        continue
      }
      entry.detachAdmissionAbort?.()
      this.queuedPromptBytes -= entry.promptBytes
      entry.reject(envelopeCarrier('not_admitted', null, code,
        `agent ${this.agentId}: queued turn rejected (${detail})`, { fencedBy: fenceHandle ?? null }))
    }
    if (remaining.length > 0) this.turnQueueEntries.push(...remaining)
  },

  async runPromptExecution(entry) {
    const { mode, sessionId, text, opts, callerBoundMs, resolve, reject } = entry
    // Re-gate at the unified session/prompt write boundary (C-013).
    const gate = this.preAdmissionError(mode, sessionId, text, entry.promptBytes, opts)
    if (gate !== null) {
      reject(gate)
      return
    }
    let handle, bindCommands
    try {
      if (mode === 'turn') bindCommands = scheduledCommandBinder(this, sessionId, opts)
      // C-010: handle minted by the Router reconciliation store BEFORE the
      // watermark and any prompt bytes; capacity fails loud pre-reservation.
      handle = this.store.mintTurnExecution({
        agentId: this.agentId,
        processGeneration: this.processGeneration,
        sessionId,
        callerCorrelation: opts?.callerCorrelation ?? null,
        delivery: mode === 'deliver' ? { opts, text } : undefined,
        ingressCorrelation: this.ingressCorrelationLookup?.(opts) ?? null,
        trafficPlane: opts?.trafficPlane ?? null,
      })
    } catch (cause) {
      reject(envelopeCarrier('not_admitted', null, cause?.code ?? 'RECONCILIATION_CAPACITY_EXHAUSTED', cause?.message ?? String(cause)))
      return
    }
    const startMono = monotonicNowMs()
    const hardDeadlineAt = Date.now() + this.deadlines.turnTimeoutMs
    const execution = new TurnExecution({
      handle,
      sessionId,
      mode,
      watermarkSeq: this.eventSeq,
      startMono,
      hardDeadlineAt,
      deadlines: mode === 'turn' ? { ...this.deadlines,
        promptReceiptTimeoutMs: scheduledReceiptDeadline(this, sessionId, opts) } : this.deadlines,
      bindingContext: opts?.bindingContext,
    })
    bindCommands?.(execution)
    // Capture the ingress-validated origin before prompt write: the first RPC
    // can precede deliver()'s receipt and the runtime's bounded cache entry.
    if (opts?.messageOrigin?.kind === 'workflow_execution') Object.defineProperty(execution, 'workflowProvenance', {
      value: Object.freeze({ ...opts.messageOrigin }), enumerable: true,
    })
    // Native's original message identity is known before write, but is not an acceptance receipt.
    execution.nativeGoalMessageId = opts?.nativeGoalContinuation?.messageId ?? null
    if (execution.nativeGoalMessageId !== null) execution.receiptMessageId = execution.nativeGoalMessageId
    execution.promptRequestId = `req-${this.processGeneration}-${this.seq + 1}`
    try {
      this.store.markAdmitted(handle, {
        eventWatermarkSeq: execution.watermarkSeq,
        promptRequestId: execution.promptRequestId,
        deadlineAtWallMs: execution.hardDeadlineAt,
      })
    } catch (cause) {
      try {
        this.store.settleDirect(handle, {
          outcome: 'not_admitted', outcomeEvidence: 'pre_write_capacity_rejection',
          errorClass: cause?.code ?? 'RECONCILIATION_CAPACITY_EXHAUSTED',
        })
      } catch { /* the original capacity failure remains authoritative */ }
      reject(envelopeCarrier('not_admitted', handle, cause?.code ?? 'RECONCILIATION_CAPACITY_EXHAUSTED',
        `agent ${this.agentId}: prompt admission capacity failed before write`, { evidence: { source: 'admission_capacity' } }))
      return
    }
    this.executions.set(handle, execution)
    if (mode === 'turn' || opts?.productSurface === true) {
      const ingress = opts?.ingressContext
      // CTR-CTX-001: identity comes only from this Router-owned process and
      // the handle minted for THIS execution. Copy only the allowlisted
      // ingress leaves so queued callers cannot mutate or inject identity.
      this.activeIngressContext = Object.freeze({
        callerAgentId: this.agentId,
        processGeneration: this.processGeneration,
        turnExecutionId: handle,
        channelNamespace: ingress?.channelNamespace,
        channelConversationId: ingress?.channelConversationId,
        feishuChatId: ingress?.feishuChatId,
        feishuConversationId: ingress?.feishuConversationId,
        feishuMessageId: ingress?.feishuMessageId,
      })
      this.activeBindingContext = opts?.bindingContext
    }
    const startedWall = Date.now()
    execution.phase = 'prompt_sending'
    try {
      execution.phase = 'receipt_pending'
      const receipt = await this.promptWrite(execution, sessionId, text, opts)
      execution.promptMs = Date.now() - startedWall
      if (!execution.settled) execution.phase = 'running'
      if (mode === 'deliver') {
        // Receipt-only: the caller returns now; the execution keeps its
        // terminal/unknown fence tracking in the background (C-010).
        const acceptance = {
          accepted: true,
          sessionId,
          messageId: execution.receiptMessageId,
          ms: Date.now() - startedWall,
          reconciliationHandle: handle,
          evidence: execution.evidenceSnapshot(),
          ...(receipt?.sessionGeneration ? {sessionGeneration:receipt.sessionGeneration} : {}),
          ...(receipt?.mainResolution ? {mainResolution:receipt.mainResolution} : {}),
        }
        Object.defineProperty(acceptance, DELIVERY_COMPLETION, { value: execution.terminalPromise })
        resolve(acceptance)
        if (!execution.settled) this.installBackgroundTurnWatch(execution)
        await execution.queueReleasePromise
        return
      }
      const terminal = await this.awaitTerminal(execution, callerBoundMs)
      resolve({
        status: 'completed',
        reconciliationHandle: handle,
        reply: terminal.reply ?? '',
        ms: Date.now() - startedWall,
        promptMs: execution.promptMs,
        messageId: execution.receiptMessageId,
        evidence: execution.evidenceSnapshot(),
      })
    } catch (error) {
      this.handleExecutionCallerError(execution, error, reject)
    } finally {
      if (mode === 'turn' || opts?.productSurface === true) {
        // Clear both turn-scoped contexts together before the single-flight
        // queue may install the next turn's values.
        this.activeBindingContext = undefined
        this.activeIngressContext = undefined
      }
    }
  },

  promptWrite,

  /** Wait for exact terminal + idle within min(turn deadline, caller bound). */
  awaitTerminal(execution, callerBoundMs) {
    const callerDeadlineMono = callerBoundMs !== undefined
      ? execution.startMono + callerBoundMs
      : Number.POSITIVE_INFINITY
    const waitDeadlineMono = Math.min(execution.turnDeadlineMono, callerDeadlineMono)
    const remaining = waitDeadlineMono - monotonicNowMs()
    execution.deadlineTimer = setTimeout(() => {
      if (execution.settled) return
      const source = callerDeadlineMono <= execution.turnDeadlineMono ? 'caller_wait_exceeded' : 'turn_deadline_exceeded'
      // C-014: timeout without termination proof -> outcome_unknown.
      this.markExecutionUnknown(execution, source)
      execution.terminalReject?.(envelopeCarrier('outcome_unknown', execution.handle, 'AGENT_PROCESS_TURN_OUTCOME_UNKNOWN',
        `turn for session ${execution.sessionId} (agent ${this.agentId}) passed its ${source === 'turn_deadline_exceeded' ? 'turn deadline' : 'caller wait bound'} without termination proof — outcome_unknown`,
        {
          source,
          deadlineAtWallMs: execution.hardDeadlineAt,
          evidence: execution.evidenceSnapshot(),
        }))
      execution.terminalReject = undefined
    }, Math.max(0, remaining))
    execution.deadlineTimer.unref?.()
    return execution.terminalPromise
  },

  /** deliver(): background turn-deadline watch — unknown + fence, no caller. */
  installBackgroundTurnWatch(execution) {
    const remaining = execution.turnDeadlineMono - monotonicNowMs()
    execution.deadlineTimer = setTimeout(() => {
      if (execution.settled) return
      this.markExecutionUnknown(execution, 'turn_deadline_exceeded')
    }, Math.max(0, remaining))
    execution.deadlineTimer.unref?.()
  },

  handleExecutionCallerError(execution, error, reject) {
    if (error?.envelope === 'outcome_unknown') {
      if (!execution.unknownMarked) this.markExecutionUnknown(execution, error.source ?? 'unknown_source')
      reject(error)
      return
    }
    if (error?.envelope === 'not_admitted' && error.proven === 'zero_byte') {
      // Proven zero-byte: definitive not_admitted — no unknown fence. The
      // settlement usually already happened synchronously at the write
      // boundary (request sync-throw path); this is the idempotent backstop.
      if (!execution.settled) {
        try {
          this.store.settleDirect(execution.handle, {
            outcome: 'not_admitted',
            outcomeEvidence: 'proven_zero_byte_rejection',
            errorClass: error.code,
          })
        } catch (cause) {
          this.auditBounded({ kind: 'settlement_conflict', detail: redactSensitiveText(String(cause?.message ?? cause)) })
        }
        this.finishExecution(execution)
      }
      reject(error)
      return
    }
    // Stream/process-level rejection with the outcome unproven (C-004 /
    // C-017): stdin failure, child error/exit, input freeze — admission or
    // termination cannot be proven, so the execution enters outcome_unknown;
    // the fatal/exit machinery owns its late settlement.
    const admissionUnproven = error?.code === 'AGENT_PROCESS_UNAVAILABLE'
      || error?.code === 'AGENT_PROCESS_EXITED'
      || error?.source === 'stdin_write_failed'
    if (admissionUnproven && !execution.settled) {
      if (!execution.unknownMarked) this.markExecutionUnknown(execution, error?.source ?? 'process_unavailable')
      if (error instanceof Error && error.status === undefined) {
        error.status = 'outcome_unknown'
        error.envelope = 'outcome_unknown'
        error.reconciliationHandle = execution.handle
        error.evidence = execution.evidenceSnapshot()
      }
      reject(error)
      return
    }
    if (!execution.settled) {
      // Structured RPC error response (e.g. SESSION_WORKSPACE_MISMATCH) or
      // another definitive rejection with admission proven by the response.
      try {
        this.store.settleDirect(execution.handle, {
          outcome: 'failed',
          outcomeEvidence: 'rpc_error_response',
          terminationEvidence: null,
          errorClass: error?.code ?? null,
        })
      } catch (cause) {
        this.auditBounded({ kind: 'settlement_conflict', detail: redactSensitiveText(String(cause?.message ?? cause)) })
      }
      this.finishExecution(execution)
    }
    if (error instanceof Error && error.status === undefined) {
      error.status = 'failed'
      error.envelope = 'failed'
      error.reconciliationHandle = execution.handle
      error.evidence = execution.evidenceSnapshot()
    }
    reject(error)
  },
}
