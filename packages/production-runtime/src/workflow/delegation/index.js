import { createWorkflowChannel } from './channel.js'
import { closed, decide, decision, live, requireFact, sameTask, taskRecord, uuid } from './coordinates.js'
import { inWindow, intact, issueRecord } from './projection.js'
import { reviewProbe } from './polarity.js'

const blocked = detail => Object.freeze({
  ok: false, error: Object.freeze({ code: 'authOrObsBoundary', detail }),
})
const denied = blocked('denied')
const unavailable = blocked('unavailable')
const transport = c => typeof c === 'function' ? c : createWorkflowChannel(c)

function sameTurn(a, b) {
  return ['agentId', 'sessionId', 'turnExecutionId', 'processGeneration'].every(k => a[k] === b[k])
}

// Installed by the trusted parent only. No invocation parameters are forwarded
// to this constructor. Neither the registry nor a transport is a model tool.
export function createWorkflowDelegation({
  channel, verifierChannel, resolvePrincipal, resolveTask, now = Date.now,
}) {
  requireFact(typeof resolvePrincipal === 'function' && typeof resolveTask === 'function')
  const primary = transport(channel)
  const verifier = verifierChannel && transport(verifierChannel)
  const issued = new WeakMap()
  const seen = new Set()

  function reserve(...ids) {
    // Re-use of received IDs cannot authorize a second operation. Exhaustion
    // stops issuance and review, never evicts an entry to make room.
    requireFact(seen.size + ids.length <= 65536 && new Set(ids).size === ids.length &&
      ids.every(id => uuid(id) && !seen.has(id)))
    for (const id of ids) seen.add(id)
  }

  async function identity(turn) {
    live(turn)
    const principal = await resolvePrincipal(turn.agentId)
    live(turn)
    requireFact(uuid(principal))
    return principal
  }

  async function send(turn, principalId, kind, body) {
    live(turn)
    const exchange = ['existence', 'denial'].includes(kind) ? verifier : primary
    requireFact(typeof exchange === 'function')
    const reply = await exchange(Object.freeze({
      agentId: turn.agentId, principalId, kind, body: Object.freeze(body),
    }))
    live(turn)
    return reply
  }

  async function assigned(turn, task) {
    live(turn)
    const current = await resolveTask(turn)
    if (current === null || !sameTask(task, taskRecord(current)) || turn.sessionId !== task.target_session_id) {
      return false
    }
    return await identity(turn) === task.recipient_principal_id
  }

  async function guard({ turn, action, instanceId }) {
    try {
      live(turn)
      const assignment = await resolveTask(turn)
      live(turn)
      if (assignment === null) return null // positive registry result: native execution
      const task = taskRecord(assignment)
      if (!['workflow_instance_detail', 'fresh-read'].includes(action) ||
        instanceId !== task.instance_id || !await assigned(turn, task)) return denied
      const query = decision(task, task.recipient_principal_id, action)
      const reply = await send(turn, task.recipient_principal_id, 'decisions', query)
      if (!decide(reply, query) || !await assigned(turn, task)) return denied
      live(turn)
      return null // The native request still runs under this Agent's credential.
    } catch {
      return unavailable
    }
  }

  async function issue(args) {
    try {
      if (!closed(args, ['turn', 'targetTurn'])) return denied
      const { turn, targetTurn } = args
      live(targetTurn)
      live(turn)
      const task = taskRecord(await resolveTask(targetTurn))
      const owner = async () => await resolveTask(turn) === null &&
        await identity(turn) === task.issuer_principal_id
      if (turn.agentId === targetTurn.agentId || !await owner() ||
        !await assigned(targetTurn, task)) return denied
      const { domain_id, instance_id, binding_id } = task
      const snapshot = await send(turn, task.issuer_principal_id, 'snapshot',
        { domain_id, instance_id, binding_id })
      const record = issueRecord(snapshot, task, targetTurn)
      reserve(record.request_id)
      if (!await owner() || !await assigned(targetTurn, task)) return denied
      live(turn)
      live(targetTurn)
      if (!inWindow(record.binding, now)) return denied
      const handle = Object.freeze(Object.create(null))
      issued.set(handle, record)
      return Object.freeze({ ok: true, handle })
    } catch {
      return unavailable
    }
  }

  async function consume(args) {
    try {
      if (!closed(args, ['turn', 'handle'])) return denied
      const { turn, handle } = args
      const record = issued.get(handle)
      if (!record || !intact(record) || !sameTurn(turn, record.targetTurn)) return denied
      const { task, payload, binding, request_id } = record
      if (!await assigned(turn, task) || !inWindow(binding, now)) return denied
      live(record.targetTurn)
      const actor = task.recipient_principal_id
      const query = { ...decision(task, actor, 'consume'), binding, request_id,
        content_digest: payload.content_digest }
      const response = await send(turn, actor, 'decisions', query)
      if (!decide(response, query) || !await assigned(turn, task)) return denied
      live(record.targetTurn)
      live(turn)
      if (!intact(record) || !inWindow(binding, now)) return denied
      return Object.freeze({ ok: true, payload })
    } catch {
      return unavailable
    }
  }

  return Object.freeze({ guard, issue, consume,
    probe: reviewProbe({ send, identity, resolveTask, reserve }) })
}
