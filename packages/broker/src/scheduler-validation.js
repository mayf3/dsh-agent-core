import { createRequire } from 'node:module'

// The scheduler schedule layer depends on the optional `croner` package. Load
// it only when a Scheduler schedule leaf is actually validated so importing
// mapping.js (and the generic broker surface) does not eagerly require it.
let scheduleModule
function loadScheduleModule() {
  if (scheduleModule === undefined) {
    const require = createRequire(import.meta.url)
    scheduleModule = require('../../scheduler/src/schedule.js')
  }
  return scheduleModule
}

const SCHEDULE_LEAVES = ['cron_expr', 'at', 'every_ms', 'timezone']
const DELIVERY_LEAVES = ['delivery_target', 'destination', 'best_effort']
const MUTABLE = [
  'name', 'schedule_kind', ...SCHEDULE_LEAVES, 'message', 'timeout',
  'light_context', 'model', 'delivery_mode', ...DELIVERY_LEAVES,
  'delete_after_run', 'auto_retry', 'target_agent_id',
]

const present = (args, key) => Object.hasOwn(args, key)
const presentAny = (args, keys) => keys.some((key) => present(args, key))

/** Trim every Scheduler string leaf after structural validation. */
function trimmedArgs(args) {
  const out = {}
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string') out[key] = value.trim()
    else if (key === 'destination' && value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([nestedKey, nestedValue]) => [
        nestedKey,
        typeof nestedValue === 'string' ? nestedValue.trim() : nestedValue,
      ]))
    } else out[key] = value
  }
  return out
}

/**
 * Enforce Scheduler V1's exact cross-field conditions without touching a
 * credential, grant, handler, or store.
 */
export function validateSchedulerArguments(operation, rawArgs, { nowMs = Date.now() } = {}) {
  const args = trimmedArgs(rawArgs)
  const violations = []

  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string' && value.length === 0) violations.push(`property "${key}" must not be empty or whitespace-only`)
  }
  if (args.destination) {
    for (const key of ['channel', 'to']) {
      if (typeof args.destination[key] === 'string' && args.destination[key].length === 0) {
        violations.push(`property "destination.${key}" must not be empty or whitespace-only`)
      }
    }
  }

  if (operation === 'update' && !presentAny(args, MUTABLE)) {
    violations.push('update requires at least one mutable property besides job_id')
  }

  // SCHEDULER_CONTROL_PLANE_RELIABILITY_V1 §5.1: the persisted logical key is
  // the ONLY create idempotency anchor (never the display name). It is ALSO a
  // legitimate exact-match filter on list — the canonical read-back surface
  // (§5.1.5) and the relay's lost-response reconcile both depend on it.
  if (operation === 'create' && !present(args, 'logical_key')) {
    violations.push('create requires logical_key (stable caller-provided logical identity)')
  }
  if (present(args, 'logical_key') && !['create', 'list'].includes(operation)) {
    violations.push('logical_key is only valid on create (and as a list read-back filter)')
  }
  if (operation === 'clone_disabled' && !present(args, 'new_logical_key')) {
    violations.push('clone_disabled requires new_logical_key (stable caller-provided logical identity)')
  }
  if (present(args, 'new_logical_key') && operation !== 'clone_disabled') {
    violations.push('new_logical_key is only valid on clone_disabled')
  }
  if (present(args, 'expected_revision')) {
    const revision = args.expected_revision
    const shapeOk = revision !== null && typeof revision === 'object' && !Array.isArray(revision)
      && Number.isSafeInteger(revision.schedule_revision) && revision.schedule_revision >= 1
      && Number.isSafeInteger(revision.updated_at_ms) && revision.updated_at_ms >= 1
    if (!shapeOk) {
      violations.push('expected_revision must be {schedule_revision: integer >= 1, updated_at_ms: integer >= 1}')
    }
    if (!['update', 'enable', 'disable', 'remove', 'clone_disabled'].includes(operation)) {
      violations.push('expected_revision is only valid on update/enable/disable/remove/clone_disabled')
    }
  }
  if (operation === 'clone_disabled' && !present(args, 'expected_revision')) {
    violations.push('clone_disabled requires expected_revision {schedule_revision, updated_at_ms}')
  }

  const hasScheduleKind = present(args, 'schedule_kind')
  if (!hasScheduleKind && presentAny(args, SCHEDULE_LEAVES)) {
    violations.push('schedule leaves require schedule_kind')
  }
  if (hasScheduleKind) {
    const kind = args.schedule_kind
    const required = kind === 'cron' ? ['cron_expr', 'timezone'] : kind === 'at' ? ['at'] : kind === 'every' ? ['every_ms'] : []
    const forbidden = kind === 'cron' ? ['at', 'every_ms']
      : kind === 'at' ? ['cron_expr', 'every_ms', 'timezone']
        : kind === 'every' ? ['cron_expr', 'at', 'timezone'] : []
    for (const key of required) if (!present(args, key)) violations.push(`schedule_kind=${kind} requires ${key}`)
    for (const key of forbidden) if (present(args, key)) violations.push(`schedule_kind=${kind} forbids ${key}`)

    if (required.every((key) => present(args, key)) && forbidden.every((key) => !present(args, key))) {
      try {
        if (kind === 'cron' || kind === 'every') {
          const { normalizeSchedule } = loadScheduleModule()
          if (kind === 'cron') normalizeSchedule({ kind: 'cron', expr: args.cron_expr, tz: args.timezone }, { nowMs })
          if (kind === 'every') normalizeSchedule({ kind: 'every', everyMs: args.every_ms }, { nowMs })
        }
      } catch (error) {
        violations.push(error instanceof Error ? error.message : String(error))
      }
      if (kind === 'at') {
        let atMs = null
        try {
          const { parseAtToMs } = loadScheduleModule()
          atMs = parseAtToMs(args.at, nowMs)
        } catch (error) {
          violations.push(error instanceof Error ? error.message : String(error))
        }
        if (atMs === null) violations.push('at must be a valid relative duration or ISO instant')
        else if (atMs <= nowMs) violations.push('at must normalize to an instant later than the mutation timestamp')
      }
    }
  }

  const hasDeliveryMode = present(args, 'delivery_mode')
  if (!hasDeliveryMode && presentAny(args, DELIVERY_LEAVES)) {
    violations.push('delivery leaves require delivery_mode')
  }
  if (hasDeliveryMode) {
    if (args.delivery_mode === 'announce') {
      const targetCount = Number(present(args, 'delivery_target')) + Number(present(args, 'destination'))
      if (targetCount !== 1) violations.push('delivery_mode=announce requires exactly one of delivery_target or destination')
    } else if (presentAny(args, DELIVERY_LEAVES)) {
      violations.push(`delivery_mode=${args.delivery_mode} forbids delivery_target, destination, and best_effort`)
    }
  }

  return { violations, args }
}

function requireTrustedString(context, key, violations) {
  const value = context?.[key]
  if (typeof value !== 'string' || value.trim() === '') {
    violations.push(`trusted context ${key} is required`)
    return undefined
  }
  return value.trim()
}

/** Validate the Parent-owned identity/turn context before any local access. */
export function validateSchedulerTrustedContext(context, args) {
  const violations = []
  const callerAgentId = requireTrustedString(context, 'callerAgentId', violations)
  if (!Number.isSafeInteger(context?.processGeneration) || context.processGeneration < 1) {
    violations.push('trusted context processGeneration must be a positive safe integer')
  }
  requireTrustedString(context, 'turnExecutionId', violations)

  if (typeof context?.agentId !== 'string' || context.agentId.trim() === ''
    || context.agentId !== callerAgentId || context.callerAgentId !== callerAgentId) {
    violations.push('trusted context callerAgentId must exactly match the actual gateway agentId')
  }

  if (args.delivery_target === 'current_conversation') {
    if (context?.channelNamespace !== 'feishu') violations.push('current_conversation requires trusted channelNamespace=feishu')
    const chatId = context?.feishuChatId
    if (typeof chatId !== 'string' || chatId.length === 0 || chatId.trim() !== chatId || /\s/.test(chatId)) {
      violations.push('current_conversation requires an exact trusted feishuChatId')
    }
  }
  return violations
}
