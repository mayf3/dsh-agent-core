/**
 * AGENT_CORE_TIMER_ESCALATION_V1 CTR-WTE-004/006 — bounded HR escalation
 * readback/generation fence guard and notification/authority separation.
 *
 * Every accepted `HR_ESCALATION_WAKE` is only a wake hint. Before any HR
 * action, a bounded Svc readback must prove the instance/Visit is still
 * current, non-terminal, not recovered, and at the event's generation. A
 * stale generation or terminal/recovered readback returns `STOP_NOOP` with
 * zero actions and zero notifications. Notification delivery through
 * `createFeishuDeliver` (`feishu.reply`) is recorded as a separate fact and
 * never becomes Svc business authority.
 */

import { auditTimerEscalation, workflowTimerEscalationEnabled } from '../../../workflow-execution/src/recovery/timer-escalation.js'
import { validateHrEscalationWakePayload } from '../../../product-api/src/hr-escalation-wakes.js'

export const HR_ESCALATION_STOP_NOOP = 'STOP_NOOP'
export const HR_ESCALATION_PROCEED = 'PROCEED'
export const HR_ESCALATION_MAX_STEPS = 5
export const HR_ESCALATION_TURN_TIMEOUT_MS = 300_000
export const HR_ESCALATION_READBACK_TIMEOUT_MS = 5_000
export const HR_ESCALATION_SVC_AUTHORITY = 'SVC_READBACK'

const TERMINAL_STATES = new Set([
  'COMPLETED', 'CANCELLED', 'CANCELED', 'ARCHIVED', 'FAILED', 'TERMINATED',
  'ABORTED', 'SUCCEEDED', 'CLOSED', 'SETTLED', 'ENDED', 'FINISHED', 'SKIPPED', 'COMPLETED_WITH_FAILURE',
])
const RECOVERED_STATES = new Set([
  'RECOVERED', 'RESOLVED', 'RESUMED', 'HANDLED', 'DISMISSED', 'DONE', 'NORMAL',
])
const ACTIVE_TARGET_STATES = new Set(['ENABLED', 'ACTIVE', 'RUNNABLE', 'AVAILABLE'])

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stop(code, category, extra = {}) {
  return Object.freeze({
    decision: HR_ESCALATION_STOP_NOOP,
    status: HR_ESCALATION_STOP_NOOP,
    stop: true,
    noop: true,
    code,
    category,
    ...extra,
  })
}

function proceed(extra = {}) {
  return Object.freeze({
    decision: HR_ESCALATION_PROCEED,
    status: HR_ESCALATION_PROCEED,
    stop: false,
    noop: false,
    code: 'current',
    ...extra,
  })
}

function normalizedState(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : null
}

function observedValues(objects, keys) {
  return objects.flatMap(source => keys.filter(key => Object.hasOwn(source, key)).map(key => source[key]))
}

// Read only known Svc containers. Both Visit aliases can be present, and a
// current outer projection cannot overrule a stale or terminal nested one.
function readbackObjects(body) {
  const sources = new Set([body])
  for (const source of sources) {
    for (const key of ['workflow', 'instance', 'currentNode', 'nodeVisit', 'visit', 'currentVisit', 'currentNodeVisit', 'detail', 'current_visit']) {
      if (plainObject(source[key])) sources.add(source[key])
    }
  }
  return [...sources]
}

function sameId(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  return left.toLowerCase() === right.toLowerCase()
}

function unwrapReadback(readback) {
  if (!plainObject(readback)) return { ok: false, code: 'readback_invalid' }
  if (readback.ok === false) return { ok: false, code: 'readback_unavailable' }
  if (readback.ok === true) {
    if (!plainObject(readback.result)) return { ok: false, code: 'readback_invalid' }
    return { ok: true, body: readback.result }
  }
  return { ok: true, body: readback }
}

/**
 * Evaluate a Svc instance/Visit readback against the accepted escalation
 * event. Returns PROCEED only when the exact Visit, generation and active
 * exception are proven; every stale/terminal/recovered/invalid condition is
 * a zero-side-effect STOP_NOOP.
 */
export function evaluateHrEscalationReadback(readback, expected) {
  if (!plainObject(expected) || typeof expected.workflowInstanceId !== 'string'
    || typeof expected.nodeVisitId !== 'string' || !Number.isInteger(expected.generation)) {
    return stop('invalid_expected', 'invalid')
  }
  const unwrapped = unwrapReadback(readback)
  if (!unwrapped.ok) return stop(unwrapped.code, 'unavailable')
  const objects = readbackObjects(unwrapped.body)

  // Require affirmative, consistent identity. Do not let the first key
  // mask a contradictory nested Visit, generation, or terminal indicator.
  const workflowIds = observedValues(objects, ['workflowInstanceId', 'workflow_instance_id', 'instanceId'])
  const visitIds = observedValues(objects, ['nodeVisitId', 'node_visit_id', 'visitId'])
  const currentIds = observedValues(objects, ['currentNodeVisitId', 'currentVisitId', 'current_node_visit_id'])
  if (!workflowIds.length || workflowIds.some(id => !sameId(id, expected.workflowInstanceId))) {
    return stop('workflow_instance_mismatch', 'invalid')
  }
  if (currentIds.some(id => !sameId(id, expected.nodeVisitId))) return stop('visit_superseded', 'recovered')
  if (!(visitIds.length || currentIds.length) || visitIds.some(id => !sameId(id, expected.nodeVisitId))) {
    return stop('node_visit_mismatch', 'invalid')
  }

  let active = false
  for (const source of objects) {
    if (source.terminal === true || source.is_terminal === true || source.isTerminal === true || source.instanceTerminal === true
      || source.visitTerminal === true) return stop('terminal', 'terminal')
    if (source.recovered === true || source.resolved === true || source.resumed === true
      || source.exceptionResolved === true || source.escalationResolved === true) return stop('recovered', 'recovered')
    if (source.current === false || source.isCurrent === false || source.visitCurrent === false
      || source.hasActiveVisit === false) return stop('visit_not_current', 'recovered')
    for (const key of ['status', 'state', 'workflowStatus', 'workflowState', 'instanceStatus', 'visitStatus']) {
      const state = normalizedState(source[key])
      if (TERMINAL_STATES.has(state)) return stop('terminal_state', 'terminal', { state })
      if (RECOVERED_STATES.has(state)) return stop('recovered_state', 'recovered', { state })
    }
    for (const flag of ['escalationActive', 'exceptionActive', 'needsEscalation', 'hrEscalationActive']) {
      if (source[flag] === false) return stop('escalation_not_active', 'recovered')
      if (source[flag] === true) active = true
    }
    for (const key of ['activeReasons', 'reasons']) {
      if (!Array.isArray(source[key])) continue
      if (!source[key].includes(expected.reason)) return stop('reason_not_active', 'recovered')
      if (key === 'activeReasons') active = true
    }
  }

  const generations = observedValues(objects, [
    'generation', 'visitGeneration', 'nodeVisitGeneration', 'currentGeneration', 'currentVisitGeneration',
  ])
  if (!generations.length || generations.some(value => !Number.isSafeInteger(value) || value <= 0)) {
    return stop('generation_unreadable', 'invalid')
  }
  if (generations.some(value => value !== expected.generation)) return stop('stale_generation', 'stale_generation')

  // Agent identity and recovery flags can occur on the instance, Visit or
  // target object. A single recovered fact fences all positive hints.
  if (expected.reason === 'AGENT_NOT_FOUND' || expected.reason === 'AGENT_DISABLED') {
    const targets = objects.map(source => source.targetAgent).filter(plainObject)
    const ids = [...observedValues(objects, ['targetAgentId']), ...observedValues(targets, ['agentId', 'id'])]
    if (expected.targetAgentId != null && ids.some(id => id !== expected.targetAgentId)) {
      return stop('target_agent_mismatch', 'invalid')
    }
    const missing = expected.reason === 'AGENT_NOT_FOUND'
    for (const source of objects) {
      if (source.targetAgentRunnable === true || source.agentRunnable === true || source.targetAgentEnabled === true
        || (missing && source.targetAgentExists === true)) return stop('target_agent_recovered', 'recovered')
      if (missing ? source.targetAgentExists === false : source.targetAgentEnabled === false) active = true
    }
    for (const target of targets) {
      if (target.enabled === true || target.runnable === true || target.recovered === true
        || [target.status, target.state].some(value => ACTIVE_TARGET_STATES.has(normalizedState(value)))
        || (missing && (target.exists === true || target.found === true))
        || (!missing && target.disabled === false && target.exists !== false && target.found !== false)) {
        return stop('target_agent_recovered', 'recovered')
      }
      if (missing ? target.exists === false : target.disabled === true) active = true
    }
  }
  if (!active) return stop('escalation_unconfirmed', 'invalid')

  return proceed({
    basis: Object.freeze({
      workflowInstanceId: expected.workflowInstanceId,
      nodeVisitId: expected.nodeVisitId,
      generation: expected.generation,
      reason: expected.reason ?? null,
    }),
  })
}

export const classifyHrEscalationReadback = evaluateHrEscalationReadback

function limit(value, maximum) {
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.min(Math.floor(value), maximum)) : maximum
}

// A slow or non-cooperative adapter must not keep the wake alive. Closing the
// signal also fences any retained step/delivery handles after the turn ends.
async function boundedCall(run, timeoutMs) {
  const controller = new AbortController()
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('timeout'))
      controller.abort()
    }, timeoutMs)
  })
  try {
    return await Promise.race([run(controller.signal), timeout])
  } catch {
    throw new Error(controller.signal.aborted ? 'timeout' : 'failed')
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export function createBoundedHrEscalationReadbackGuard(options = {}) {
  const { readback, timeoutMs, clock = Date.now } = options
  const enabled = workflowTimerEscalationEnabled(options)
  if (typeof readback !== 'function') throw new TypeError('hr-escalation-guard: readback function is required')
  const boundedTimeoutMs = limit(timeoutMs, HR_ESCALATION_READBACK_TIMEOUT_MS)

  async function guardReadback(expected, remainingMs = boundedTimeoutMs) {
    if (!enabled) return stop('disabled', 'disabled')
    if (!plainObject(expected) || typeof expected.workflowInstanceId !== 'string'
      || typeof expected.nodeVisitId !== 'string' || !Number.isInteger(expected.generation)) {
      return stop('invalid_expected', 'invalid')
    }
    try {
      const result = await boundedCall(signal => readback(expected, { signal, clock }), Math.min(boundedTimeoutMs, remainingMs))
      return evaluateHrEscalationReadback(result, expected)
    } catch (error) {
      const timedOut = error.message === 'timeout'
      return stop(timedOut ? 'readback_timeout' : 'readback_failed', 'unavailable', { timedOut })
    }
  }

  return Object.freeze({
    timeoutMs: boundedTimeoutMs,
    evaluate: evaluateHrEscalationReadback,
    readAndEvaluate: guardReadback,
  })
}

function notificationFact(payload, deliveryStatus, code, log) {
  const { requestId, workflowInstanceId, nodeVisitId, reason, generation } = payload
  auditTimerEscalation(log, 'hr_escalation_notification', payload, deliveryStatus, {
    notificationStatus: deliveryStatus,
  })
  return Object.freeze({
    kind: 'hr-escalation-notification',
    requestId, workflowInstanceId, nodeVisitId, reason, generation,
    channel: 'feishu',
    delivered: deliveryStatus === 'DELIVERED',
    deliveryStatus,
    code,
    businessAuthority: HR_ESCALATION_SVC_AUTHORITY,
    resolvesEscalation: false,
    businessStateChanged: false,
  })
}

// Never copy arbitrary replies, channel identifiers, model content or adapter
// errors into the notification record. A custom notifier supplies only a
// delivery fact. The built-in createFeishuDeliver seam rejects on send failure.
export async function deliverHrEscalationNotification(options = {}) {
  const { deliver, notify, text, delivery, jobId, log, gate, execution } = options
  const payload = Object.freeze(validateHrEscalationWakePayload(options.payload))
  const record = (status, code) => notificationFact(payload, status, code, log)
  if (!workflowTimerEscalationEnabled(options)) return record('NOT_ATTEMPTED', 'disabled')
  if (typeof deliver !== 'function' && typeof notify !== 'function') {
    return record('NOT_ATTEMPTED', 'delivery_unavailable')
  }
  const target = plainObject(delivery) && delivery.channel !== undefined
    ? delivery
    : { mode: 'announce', channel: 'feishu', to: delivery?.to ?? delivery }
  const job = { id: jobId ?? `hr-escalation:${payload.requestId}`, hrEscalation: true, delivery: target }
  const notificationText = typeof text === 'string' && text !== '' ? text
    : `[HR_ESCALATION] ${payload.reason} workflow=${payload.workflowInstanceId} visit=${payload.nodeVisitId} generation=${payload.generation}`
  try {
    const receipt = await boundedCall(signal => {
      if (typeof notify === 'function') {
        let attempted = false
        const send = typeof deliver !== 'function' ? undefined : (request) => {
          if (attempted || signal.aborted) throw new Error('delivery_fenced')
          attempted = true
          return deliver({ ...request, job: { ...request?.job, hrEscalation: true }, signal })
        }
        return notify({ payload, gate, execution, deliver: send, delivery, text, signal })
      }
      return deliver({ job, result: { status: 'error', error: 'HR_ESCALATION' }, text: notificationText, signal })
    }, limit(options.timeoutMs, HR_ESCALATION_TURN_TIMEOUT_MS))
    if (receipt?.deliveryStatus === 'NOT_ATTEMPTED') return record('NOT_ATTEMPTED', 'delivery_not_attempted')
    if (receipt?.deliveryStatus === 'UNKNOWN') return record('UNKNOWN', 'delivery_unconfirmed')
    if (receipt === false || receipt?.ok === false || receipt?.delivered === false
      || receipt?.deliveryStatus === 'NOT_DELIVERED' || (receipt?.code != null && receipt.code !== 0)) {
      return record('NOT_DELIVERED', 'delivery_failed')
    }
    const confirmed = receipt?.delivered === true || receipt?.deliveryStatus === 'DELIVERED'
      || (typeof notify !== 'function' && (receipt?.code === 0 || receipt?.ok === true
        || (typeof receipt?.messageId === 'string' && receipt.messageId.trim() !== '')))
    return confirmed ? record('DELIVERED', null) : record('UNKNOWN', 'delivery_unconfirmed')
  } catch (error) {
    return error.message === 'timeout'
      ? record('UNKNOWN', 'delivery_timeout')
      : record('NOT_DELIVERED', 'delivery_failed')
  }
}

function businessStatus(gate) {
  if (gate?.decision === HR_ESCALATION_PROCEED) return 'ACTIVE'
  if (gate?.category === 'recovered') return 'RECOVERED'
  if (gate?.category === 'terminal') return 'TERMINAL'
  return 'UNKNOWN'
}

/**
 * A turn shares one absolute deadline across Svc, trusted execution and
 * notification. Only pre-execution failures may leave a wake for recovery.
 * After a write or send may have started, the outcome is never auto-replayed.
 */
export function createHrEscalationProcessor(options = {}) {
  const { execute, notify, deliver, notificationDelivery, notificationText, log, clock = Date.now } = options
  const enabled = workflowTimerEscalationEnabled(options)
  const guard = createBoundedHrEscalationReadbackGuard({ ...options, timeoutMs: options.readbackTimeoutMs })
  const maxSteps = limit(options.maxSteps, HR_ESCALATION_MAX_STEPS)
  const turnTimeoutMs = limit(options.turnTimeoutMs, HR_ESCALATION_TURN_TIMEOUT_MS)

  async function process(input) {
    let payload
    let gate
    let steps = 0
    let notification = null
    const finish = (status, code, ok = true) => {
      const facts = {
        steps,
        category: gate?.category ?? null,
        businessStatus: businessStatus(gate),
        notificationStatus: notification?.deliveryStatus ?? 'NOT_ATTEMPTED',
      }
      auditTimerEscalation(log, 'hr_escalation_guard', payload, status, facts)
      return {
        ok, status, code, gate, notification, ...facts,
        decision: status === 'PROCEEDED' ? HR_ESCALATION_PROCEED : status,
        timedOut: code === 'turn_timeout' || code === 'readback_timeout',
        notificationSeparateFromAuthority: true,
        businessAuthority: HR_ESCALATION_SVC_AUTHORITY,
        businessResolvedByNotification: false,
      }
    }

    try {
      payload = Object.freeze(validateHrEscalationWakePayload(input))
    } catch {
      return finish(HR_ESCALATION_STOP_NOOP, 'invalid_payload', false)
    }
    const startedAt = clock()
    const start = performance.now()
    const remaining = () => Math.max(0, turnTimeoutMs - Math.max(performance.now() - start, clock() - startedAt))
    gate = await guard.readAndEvaluate(payload, turnTimeoutMs)
    if (gate.decision !== HR_ESCALATION_PROCEED) {
      const handled = ['stale_generation', 'terminal', 'recovered'].includes(gate.category)
      return finish(HR_ESCALATION_STOP_NOOP, gate.code, handled)
    }
    let execution
    const executionBudget = remaining()
    if (!executionBudget) return finish('STOP_BOUNDED', 'turn_timeout', false)
    if (typeof execute === 'function') {
      let exhausted = false
      try {
        execution = await boundedCall(signal => {
          const step = () => {
            if (signal.aborted || !remaining()) throw new Error('turn_timeout')
            if (steps >= maxSteps) {
              exhausted = true
              throw new Error('step_budget_exceeded')
            }
            return ++steps
          }
          return execute({ payload, gate, step, signal, maxSteps, remainingSteps: () => maxSteps - steps })
        }, executionBudget)
      } catch (error) {
        if (exhausted) return finish('STOP_BOUNDED', 'step_budget_exceeded')
        if (error.message === 'timeout' || !remaining()) return finish('STOP_BOUNDED', 'turn_timeout')
        return finish('STOP_BOUNDED', 'execution_failed')
      }
      if (exhausted || (Array.isArray(execution?.actions) && execution.actions.length > maxSteps)
        || (Number.isInteger(execution?.steps) && execution.steps > maxSteps)) {
        return finish('STOP_BOUNDED', 'step_budget_exceeded')
      }
    }

    const notificationBudget = remaining()
    if (!notificationBudget) return finish('STOP_BOUNDED', 'turn_timeout')
    if (typeof notify === 'function' || typeof deliver === 'function') {
      notification = await deliverHrEscalationNotification({
        workflowTimerEscalationEnabled: enabled,
        log, payload, gate, execution, notify, deliver,
        text: notificationText, delivery: notificationDelivery, timeoutMs: notificationBudget,
      })
      if (notification.code === 'delivery_timeout') return finish('STOP_BOUNDED', 'turn_timeout')
    }
    return finish('PROCEEDED', 'current')
  }

  return Object.freeze({
    maxSteps, turnTimeoutMs,
    readbackTimeoutMs: guard.timeoutMs,
    evaluate: evaluateHrEscalationReadback,
    readAndEvaluate: guard.readAndEvaluate,
    process,
  })
}
