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

import { validateHrEscalationWakePayload } from '../../../product-api/src/hr-escalation-wakes.js'

export const HR_ESCALATION_STOP_NOOP = 'STOP_NOOP'
export const HR_ESCALATION_PROCEED = 'PROCEED'
export const HR_ESCALATION_MAX_STEPS = 5
export const HR_ESCALATION_TURN_TIMEOUT_MS = 300_000
export const HR_ESCALATION_READBACK_TIMEOUT_MS = 5_000
export const HR_ESCALATION_SVC_AUTHORITY = 'SVC_READBACK'

const TERMINAL_STATES = new Set([
  'COMPLETED', 'CANCELLED', 'CANCELED', 'ARCHIVED', 'FAILED', 'TERMINATED',
  'CLOSED', 'SETTLED', 'ENDED', 'FINISHED', 'SKIPPED', 'COMPLETED_WITH_FAILURE',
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

function firstDefined(objects, keys) {
  for (const object of objects) {
    if (!plainObject(object)) continue
    for (const key of keys) {
      if (object[key] !== undefined && object[key] !== null) return { value: object[key], source: object, key }
    }
  }
  return { value: undefined }
}

function sameId(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  return left.toLowerCase() === right.toLowerCase()
}

function unwrapReadback(readback) {
  if (!plainObject(readback)) return { ok: false, code: 'readback_invalid' }
  if (readback.ok === false) {
    const code = typeof readback.error?.code === 'string' && readback.error.code !== ''
      ? readback.error.code
      : 'readback_unavailable'
    return { ok: false, code }
  }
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
  const body = unwrapped.body
  const nested = plainObject(body.workflow) ? body.workflow : null
  const visit = plainObject(body.nodeVisit) ? body.nodeVisit
    : (plainObject(body.visit) ? body.visit : null)
  const currentNode = plainObject(body.currentNode) ? body.currentNode : null
  const instance = plainObject(body.instance) ? body.instance : null
  const targetAgent = plainObject(body.targetAgent) ? body.targetAgent : null
  const objects = [body, nested, visit, currentNode, instance].filter(plainObject)

  // Identity fence: a readback for another workflow/Visit is never authority.
  const observedWorkflowId = firstDefined(objects, ['workflowInstanceId', 'workflow_instance_id', 'instanceId'])
  if (observedWorkflowId.value !== undefined && typeof observedWorkflowId.value === 'string'
    && observedWorkflowId.value !== '' && !sameId(observedWorkflowId.value, expected.workflowInstanceId)) {
    return stop('workflow_instance_mismatch', 'invalid')
  }
  const observedVisitId = firstDefined(objects, ['nodeVisitId', 'node_visit_id', 'visitId'])
  if (observedVisitId.value !== undefined && typeof observedVisitId.value === 'string'
    && observedVisitId.value !== '' && !sameId(observedVisitId.value, expected.nodeVisitId)) {
    return stop('node_visit_mismatch', 'invalid')
  }

  // Explicit terminal / recovered facts.
  if (body.terminal === true || body.isTerminal === true || body.instanceTerminal === true
    || body.visitTerminal === true || nested?.terminal === true || visit?.terminal === true) {
    return stop('terminal', 'terminal')
  }
  if (body.recovered === true || body.resolved === true || body.resumed === true
    || body.exceptionResolved === true || body.escalationResolved === true
    || nested?.recovered === true || visit?.recovered === true) {
    return stop('recovered', 'recovered')
  }
  for (const flag of ['escalationActive', 'exceptionActive', 'needsEscalation', 'hrEscalationActive']) {
    if (body[flag] === false) return stop('escalation_not_active', 'recovered')
  }
  if (Array.isArray(body.activeReasons) && typeof expected.reason === 'string'
    && !body.activeReasons.includes(expected.reason)) {
    return stop('reason_not_active', 'recovered')
  }
  if (Array.isArray(body.reasons) && typeof expected.reason === 'string'
    && body.reasons.length > 0 && !body.reasons.includes(expected.reason)) {
    return stop('reason_not_active', 'recovered')
  }

  // Status/state fences (instance and Visit). A terminal/archived/cancelled
  // instance or Visit can never execute HR remediation.
  for (const source of [body, nested, instance, visit, visit?.nodeVisit]) {
    if (!plainObject(source)) continue
    for (const key of ['status', 'state', 'workflowStatus', 'workflowState', 'instanceStatus', 'visitStatus']) {
      const state = normalizedState(source[key])
      if (state === null) continue
      if (TERMINAL_STATES.has(state)) return stop('terminal_state', 'terminal', { state })
      if (RECOVERED_STATES.has(state)) return stop('recovered_state', 'recovered', { state })
    }
  }

  // Visit currency: the event Visit must still be the current Visit.
  const currentVisitId = firstDefined(
    [body, nested],
    ['currentNodeVisitId', 'currentVisitId'],
  )
  if (currentVisitId.value !== undefined && typeof currentVisitId.value === 'string'
    && currentVisitId.value !== '' && !sameId(currentVisitId.value, expected.nodeVisitId)) {
    return stop('visit_superseded', 'recovered')
  }
  if (currentNode !== null && currentNode.nodeVisitId !== undefined
    && typeof currentNode.nodeVisitId === 'string' && currentNode.nodeVisitId !== ''
    && !sameId(currentNode.nodeVisitId, expected.nodeVisitId)) {
    return stop('visit_superseded', 'recovered')
  }
  for (const source of [body, visit]) {
    if (!plainObject(source)) continue
    if (source.current === false || source.isCurrent === false || source.visitCurrent === false) {
      return stop('visit_not_current', 'recovered')
    }
  }
  if (body.hasActiveVisit === false) return stop('no_active_visit', 'recovered')

  // Generation fence: the event generation must equal the current Visit
  // generation exactly (older/unknown generation = STOP_NOOP).
  const observedGeneration = firstDefined(
    [body, nested, visit, currentNode, instance],
    ['generation', 'visitGeneration', 'nodeVisitGeneration', 'currentGeneration', 'currentVisitGeneration'],
  )
  if (observedGeneration.value === undefined) {
    return stop('generation_unreadable', 'stale_generation')
  }
  if (observedGeneration.value !== expected.generation) {
    return stop('stale_generation', 'stale_generation', {
      expectedGeneration: expected.generation,
      observedGeneration: observedGeneration.value,
    })
  }

  // Target-agent recovery for AGENT_NOT_FOUND / AGENT_DISABLED wakes.
  if (expected.reason === 'AGENT_NOT_FOUND' || expected.reason === 'AGENT_DISABLED') {
    if (body.targetAgentRunnable === true || body.agentRunnable === true
      || body.targetAgentEnabled === true || body.targetAgentExists === true) {
      return stop('target_agent_recovered', 'recovered')
    }
    if (targetAgent !== null) {
      const status = normalizedState(targetAgent.status ?? targetAgent.state)
      if (status !== null && ACTIVE_TARGET_STATES.has(status)) {
        return stop('target_agent_recovered', 'recovered')
      }
      if (expected.reason === 'AGENT_DISABLED' && targetAgent.disabled === false
        && targetAgent.exists !== false && targetAgent.found !== false) {
        return stop('target_agent_recovered', 'recovered')
      }
      if (expected.reason === 'AGENT_NOT_FOUND'
        && (targetAgent.exists === true || targetAgent.found === true
          || (targetAgent.disabled === false && status !== null && ACTIVE_TARGET_STATES.has(status)))) {
        return stop('target_agent_recovered', 'recovered')
      }
    }
  }

  return proceed({
    basis: Object.freeze({
      workflowInstanceId: expected.workflowInstanceId,
      nodeVisitId: expected.nodeVisitId,
      generation: observedGeneration.value,
      reason: expected.reason ?? null,
    }),
  })
}

export const classifyHrEscalationReadback = evaluateHrEscalationReadback

function withBoundedTimeout(factory, timeoutMs, onTimeout) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    timer = setTimeout(() => {
      try { onTimeout?.() } catch { /* best effort */ }
      finish(reject, Object.assign(new Error('HR escalation readback timed out'), {
        code: 'readback_timeout',
        timeout: true,
      }))
    }, timeoutMs)
    Promise.resolve()
      .then(factory)
      .then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      )
  })
}

/**
 * Bounded Svc readback gate. `readback(payload, { signal })` is invoked once
 * with a <= timeout budget; timeout/error/malformed result is fail-closed
 * STOP_NOOP (zero HR actions). Default timeout is 5s and may be lowered by
 * configuration.
 */
export function createBoundedHrEscalationReadbackGuard({
  readback,
  timeoutMs = HR_ESCALATION_READBACK_TIMEOUT_MS,
  clock = () => Date.now(),
} = {}) {
  if (typeof readback !== 'function') {
    throw new TypeError('hr-escalation-guard: readback function is required')
  }
  const boundedTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(Math.floor(timeoutMs), 30_000)
    : HR_ESCALATION_READBACK_TIMEOUT_MS

  async function guardReadback(expected) {
    if (!plainObject(expected) || typeof expected.workflowInstanceId !== 'string'
      || typeof expected.nodeVisitId !== 'string' || !Number.isInteger(expected.generation)) {
      return stop('invalid_expected', 'invalid')
    }
    const controller = new AbortController()
    let readbackResult
    try {
      readbackResult = await withBoundedTimeout(
        () => readback(expected, { signal: controller.signal, clock }),
        boundedTimeoutMs,
        () => controller.abort(),
      )
    } catch (error) {
      const timedOut = error?.timeout === true || error?.code === 'readback_timeout'
      return stop(
        timedOut ? 'readback_timeout' : (typeof error?.code === 'string' && error.code !== '' ? error.code : 'readback_failed'),
        'unavailable',
        { timedOut },
      )
    }
    const evaluated = evaluateHrEscalationReadback(readbackResult, expected)
    return evaluated
  }

  return Object.freeze({
    timeoutMs: boundedTimeoutMs,
    evaluate: evaluateHrEscalationReadback,
    readAndEvaluate: guardReadback,
  })
}

/**
 * Record a Feishu notification through the existing `createFeishuDeliver`
 * seam while preserving strict separation from Svc business authority. The
 * returned fact never claims the escalation was resolved or the workflow
 * completed; a failed send is reported as a notification failure only.
 */
export async function deliverHrEscalationNotification({
  deliver,
  payload,
  text,
  delivery,
  result,
  jobId,
} = {}) {
  if (!plainObject(payload) || typeof payload.requestId !== 'string') {
    throw new TypeError('hr-escalation-guard: accepted escalation payload is required')
  }
  const target = plainObject(delivery) && delivery.channel !== undefined
    ? delivery
    : { mode: 'announce', channel: 'feishu', to: delivery?.to ?? delivery }
  const job = {
    id: typeof jobId === 'string' && jobId !== '' ? jobId : `hr-escalation:${payload.requestId}`,
    delivery: target,
  }
  const notificationText = typeof text === 'string' && text !== ''
    ? text
    : `[HR_ESCALATION] ${payload.reason} workflow=${payload.workflowInstanceId} visit=${payload.nodeVisitId} generation=${payload.generation}`
  const base = {
    kind: 'hr-escalation-notification',
    requestId: payload.requestId,
    workflowInstanceId: payload.workflowInstanceId,
    nodeVisitId: payload.nodeVisitId,
    reason: payload.reason ?? null,
    generation: payload.generation ?? null,
    channel: target.channel ?? null,
    to: target.to ?? null,
    businessAuthority: HR_ESCALATION_SVC_AUTHORITY,
    resolvesEscalation: false,
    businessStateChanged: false,
  }
  if (typeof deliver !== 'function') {
    return Object.freeze({
      ...base,
      delivered: false,
      deliveryStatus: 'NOT_DELIVERED',
      messageId: null,
      code: 'delivery_unavailable',
    })
  }
  try {
    const sent = await deliver({
      job,
      result: result ?? { status: 'error', error: 'HR_ESCALATION' },
      text: notificationText,
    })
    return Object.freeze({
      ...base,
      delivered: true,
      deliveryStatus: 'DELIVERED',
      messageId: typeof sent?.messageId === 'string' ? sent.messageId : null,
      code: null,
    })
  } catch (error) {
    return Object.freeze({
      ...base,
      delivered: false,
      deliveryStatus: 'NOT_DELIVERED',
      messageId: null,
      code: typeof error?.code === 'string' && error.code !== '' ? error.code : 'delivery_failed',
      detail: String(error?.message ?? error).slice(0, 200),
    })
  }
}

/**
 * Bounded single-wake processor: bounded guarded readback first, then at
 * most `maxSteps` authorized steps within `turnTimeoutMs` (default 5min).
 * STOP_NOOP invokes zero actions and zero notifications. Notification
 * delivery is attached separately and can never upgrade business authority.
 */
export function createHrEscalationProcessor({
  readback,
  execute,
  notify,
  deliver,
  notificationDelivery,
  notificationText,
  maxSteps = HR_ESCALATION_MAX_STEPS,
  turnTimeoutMs = HR_ESCALATION_TURN_TIMEOUT_MS,
  readbackTimeoutMs = HR_ESCALATION_READBACK_TIMEOUT_MS,
  clock = () => Date.now(),
} = {}) {
  const guard = createBoundedHrEscalationReadbackGuard({
    readback,
    timeoutMs: readbackTimeoutMs,
    clock,
  })
  const boundedMaxSteps = Number.isInteger(maxSteps) && maxSteps > 0 ? Math.min(maxSteps, 5) : HR_ESCALATION_MAX_STEPS

  async function process(payload) {
    let validated
    try {
      validated = validateHrEscalationWakePayload(payload)
    } catch (error) {
      return {
        status: HR_ESCALATION_STOP_NOOP,
        decision: HR_ESCALATION_STOP_NOOP,
        code: 'invalid_payload',
        error: String(error?.message ?? error).slice(0, 200),
        steps: 0,
        notification: null,
        businessAuthority: HR_ESCALATION_SVC_AUTHORITY,
      }
    }
    const gate = await guard.readAndEvaluate(validated)
    if (gate.decision !== HR_ESCALATION_PROCEED) {
      return {
        status: HR_ESCALATION_STOP_NOOP,
        decision: HR_ESCALATION_STOP_NOOP,
        code: gate.code,
        category: gate.category ?? null,
        gate,
        steps: 0,
        notification: null,
        businessAuthority: HR_ESCALATION_SVC_AUTHORITY,
      }
    }
    let steps = 0
    const controller = new AbortController()
    const step = () => {
      if (controller.signal.aborted) {
        throw Object.assign(new Error('HR escalation turn deadline exceeded'), { code: 'turn_timeout' })
      }
      steps += 1
      if (steps > boundedMaxSteps) {
        throw Object.assign(new Error(`HR escalation exceeded ${boundedMaxSteps} steps`), {
          code: 'step_budget_exceeded',
        })
      }
      return steps
    }
    let execution
    if (typeof execute === 'function') {
      try {
        execution = await withBoundedTimeout(
          () => execute({
            payload: validated,
            gate,
            step,
            signal: controller.signal,
            maxSteps: boundedMaxSteps,
            remainingSteps: () => Math.max(0, boundedMaxSteps - steps),
          }),
          turnTimeoutMs > 0 ? Math.min(turnTimeoutMs, HR_ESCALATION_TURN_TIMEOUT_MS) : HR_ESCALATION_TURN_TIMEOUT_MS,
          () => controller.abort(),
        )
      } catch (error) {
        const timedOut = error?.timeout === true || error?.code === 'turn_timeout'
        if (error?.code === 'step_budget_exceeded') {
          return {
            status: 'STOP_BOUNDED',
            decision: 'STOP_BOUNDED',
            code: 'step_budget_exceeded',
            gate,
            steps,
            notification: null,
            businessAuthority: HR_ESCALATION_SVC_AUTHORITY,
          }
        }
        return {
          status: HR_ESCALATION_STOP_NOOP,
          decision: HR_ESCALATION_STOP_NOOP,
          code: timedOut ? 'turn_timeout' : (typeof error?.code === 'string' ? error.code : 'execution_failed'),
          timedOut,
          gate,
          steps,
          notification: null,
          businessAuthority: HR_ESCALATION_SVC_AUTHORITY,
        }
      }
      if (Array.isArray(execution?.actions) && execution.actions.length > boundedMaxSteps) {
        return {
          status: 'STOP_BOUNDED',
          decision: 'STOP_BOUNDED',
          code: 'step_budget_exceeded',
          gate,
          steps: Math.max(steps, execution.actions.length),
          notification: null,
          businessAuthority: HR_ESCALATION_SVC_AUTHORITY,
        }
      }
      if (Number.isInteger(execution?.steps) && execution.steps > boundedMaxSteps) {
        return {
          status: 'STOP_BOUNDED',
          decision: 'STOP_BOUNDED',
          code: 'step_budget_exceeded',
          gate,
          steps: execution.steps,
          notification: null,
          businessAuthority: HR_ESCALATION_SVC_AUTHORITY,
        }
      }
    }

    let notification = null
    if (typeof notify === 'function') {
      try {
        notification = await notify({
          payload: validated,
          gate,
          execution,
          deliver,
          delivery: notificationDelivery,
          text: notificationText,
        })
      } catch (error) {
        notification = Object.freeze({
          kind: 'hr-escalation-notification',
          requestId: validated.requestId,
          delivered: false,
          deliveryStatus: 'NOT_DELIVERED',
          code: typeof error?.code === 'string' ? error.code : 'delivery_failed',
          businessAuthority: HR_ESCALATION_SVC_AUTHORITY,
          resolvesEscalation: false,
          businessStateChanged: false,
        })
      }
    } else if (typeof deliver === 'function') {
      notification = await deliverHrEscalationNotification({
        deliver,
        payload: validated,
        text: notificationText,
        delivery: notificationDelivery,
      })
    }

    return {
      status: 'PROCEEDED',
      decision: HR_ESCALATION_PROCEED,
      gate,
      steps,
      execution: execution ?? null,
      notification,
      notificationSeparateFromAuthority: true,
      businessAuthority: HR_ESCALATION_SVC_AUTHORITY,
      businessResolvedByNotification: false,
    }
  }

  return Object.freeze({
    maxSteps: boundedMaxSteps,
    turnTimeoutMs: Math.min(turnTimeoutMs > 0 ? turnTimeoutMs : HR_ESCALATION_TURN_TIMEOUT_MS, HR_ESCALATION_TURN_TIMEOUT_MS),
    readbackTimeoutMs: guard.timeoutMs,
    evaluate: evaluateHrEscalationReadback,
    readAndEvaluate: guard.readAndEvaluate,
    process,
  })
}
