import { randomUUID } from 'node:crypto'
import { check, hash, same, clone, string, uuid, digest, fields, SOURCES, TraceError } from '../workflow-trace-source/wire.js'
import { validateContext, scopeOf } from '../workflow-trace-source/protocol.js'

const denied = 'NOT_FOUND_OR_DENIED'
const oneDay = 86_400_000

export function selector(input) {
  fields(input, 'workflowInstanceId', 'view')
  const workflowInstanceId = uuid(input.workflowInstanceId)
  const view = Object.hasOwn(input, 'view') ? input.view : 'FULL'
  check(['FULL', 'CAUSAL', 'SUMMARY'].includes(view), denied)
  return { workflowInstanceId, view }
}

/** A single, short-lived, serial authority per protected process domain.
 * The host owns the installation binding and durable journal. No bearer
 * token, subject, provider ID or scope is chosen by the caller. */
export function createAccess({ binding, acquire, current, writeAudit, clock = Date.now }) {
  const { context, definitionVersionId, policyDigest, expiresAt } = clone(binding)
  uuid(definitionVersionId)
  digest(policyDigest)
  const started = clock()
  check(expiresAt > started && expiresAt - started <= oneDay)
  let epoch = string(context.authEpoch)
  let active = null
  let pending = 0
  let last = started
  const consumed = new Set()
  let draining = false
  const blocked = () => draining || epoch === null
  const quiesce = () => { draining = true }
  const stop = () => { epoch = null }
  function audit(action, releaseId, subject, outcome, relation = {}) {
    try {
      check(writeAudit({ action, at: String(clock()), releaseId, subject, policyDigest, outcome, ...relation }) === true, 'AUDIT_UNAVAILABLE')
    } catch {
      stop()
      throw new TraceError('AUDIT_UNAVAILABLE')
    }
  }

  async function begin(input) {
    const selected = Object.freeze(selector(input))
    check(!active && !blocked(), denied)
    const scope = Object.freeze({ ...context, view: selected.view, deliveryId: randomUUID() })
    validateContext({ ...scope, releaseId: randomUUID() })
    const publicBinding = Object.freeze({ ...selected, scope, definitionVersionId, policyDigest })
    const subject = hash([scope.authEpoch, scope.actorPrincipalId, scope.deliveryId])
    const state = { source:new Map(), holds:[], ticket:null,authorizing:null,aborted:false, barrierId:null, target:null }
    active = state
    function live() {
      const now = clock()
      if (now < last) stop()
      last = now
      check(active === state && !state.aborted && epoch === scope.authEpoch && now < expiresAt, denied)
      return now
    }
    function authorized(phase, detail) {
      const now = live()
      check(state.ticket && state.ticket.issuedAt <= now && state.ticket.expiresAt > now, denied)
      check(current(publicBinding, phase, detail) === true, denied)
      check(live() < state.ticket.expiresAt, denied)
    }
    function finish() {
      if (state.holds.length) stop()
      state.aborted = true
      if (active === state && !pending) active = null
    }
    async function prepare(releaseId, phase, detail) {
      check(!draining || (phase === 'SOURCE' && detail.action === 'release'),denied)
      check(!pending && !consumed.has(uuid(releaseId)) && releaseId !== scope.deliveryId, denied)
      const now = live()
      pending++
      consumed.add(releaseId)
      if (!state.ticket || now + 30_000 >= state.ticket.expiresAt) state.ticket = await acquire(scope)
      authorized(phase, detail)
      if (phase !== 'RECEIVER') audit(phase, releaseId, subject, 'READY')
      authorized(phase, detail)
    }
    function exit() {
      state.authorizing = null
      pending--
      if (state.aborted) active = null
    }
    async function guard({ sourceId, action, request }, send) {
      check(!pending && SOURCES.includes(sourceId))
      const body = request.body
      const { releaseId } = body.context
      check(body.action === action && sourceId === body.sourceId && same(scopeOf(body.context), scope))
      const { args } = body
      state.barrierId ??= uuid(body.barrierId)
      check(state.barrierId === body.barrierId)
      const known = state.source.get(sourceId)
      if (action === 'openInstanceSnapshot') {
        check(!known && args.workflowInstanceId === selected.workflowInstanceId)
      } else check(known === args.sourceSnapshotId)
      if (action === 'hold') {
        check(sourceId === SOURCES[state.holds.length] && (state.holds.length === 0 ||
          same(state.holds[0].range,args.range) && !state.holds[0].issued),denied)
        state.target ??= hash([args.snapshotId,args.manifestDigest])
        check(state.target === hash([args.snapshotId,args.manifestDigest]),denied)
      } else if (action === 'release') {
        const prior = state.holds.at(-1)
        check(prior && prior.sourceId === sourceId && prior.holdId === args.holdId,denied)
      } else check(state.holds.length === 0)
      const detail = { sourceId, action, request }
      try {
        await prepare(releaseId, 'SOURCE', detail)
        check(!draining || action === 'release',denied)
        state.authorizing = hash(body)
        authorized('SOURCE', detail)
        check(live() < Number(body.expiresAt), 'SNAPSHOT_EXPIRED')
        const response = await send()
        authorized('SOURCE', { ...detail, response })
        if (action === 'openInstanceSnapshot') {
          state.source.set(sourceId, string(response.body.result.candidate.body.sourceSnapshotId))
        } else if (action === 'hold') {
          const {holdId,expiresAt} = response.body.result
          state.holds.push({sourceId,holdId:uuid(holdId),expiresAt:Number(expiresAt),range:clone(args.range),issued:false})
        } else if (action === 'release') {
          check(response.body.result.released === true)
          state.holds.pop()
        }
        audit('SOURCE', releaseId, subject, 'DELIVERED')
        authorized('SOURCE', detail)
        return response
      } catch (error) {
        if (!draining || action === 'release') state.aborted = true
        audit('SOURCE', releaseId, subject, 'UNCONFIRMED')
        throw error
      } finally { if (pending) exit() }
    }
    const previous = new Map()
    async function deliver(detail, commit, confirm) {
      const releaseId = randomUUID()
      const rangeKey = hash([detail.snapshotId,detail.manifestDigest,detail.range])
      const relation = { rangeKey, viewer:hash([scope.recipient,scope.channelId,scope.purpose,scope.view]),
        replayOf:previous.get(rangeKey) ?? null }
      let issued = false
      let preparing = true
      check(!pending && typeof commit === 'function' && typeof confirm === 'function')
      try {
        await prepare(releaseId, 'RECEIVER', detail)
        authorized('RECEIVER', detail)
        audit('RECEIVER',releaseId,subject,'READY',relation)
        authorized('RECEIVER',detail)
        check(!draining && state.target === hash([detail.snapshotId,detail.manifestDigest]) &&
          state.holds.length === SOURCES.length && state.holds.every(h =>
            !h.issued && same(h.range,detail.range) && detail.expiresAt <= h.expiresAt),denied)
        const deadline = Math.min(expiresAt,detail.expiresAt,state.ticket.expiresAt)
        check(live() < deadline, 'SNAPSHOT_EXPIRED')
        // The managed transport encodes first. It must re-enter this
        // single-use gate synchronously adjacent to the descriptor write.
        // A reservation or serialization can never authorize a later send.
        const result = commit(releaseId,deadline,() => {
          check(preparing && !issued && !draining,denied)
          authorized('RECEIVER',detail)
          check(!draining && live() < deadline,'SNAPSHOT_EXPIRED')
          for (const hold of state.holds) hold.issued = true
          issued = true
        })
        preparing = false
        check(issued && !result?.then && live() < deadline, 'INTERRUPTED')
        previous.set(rangeKey,releaseId)
        audit('RECEIVER',releaseId,subject,'COMMITTED',relation)
        const acknowledged = await confirm(result,releaseId)
        check(live() < deadline,'INTERRUPTED')
        authorized('RECEIVER', detail)
        audit('RECEIVER',releaseId,subject,'DELIVERED',relation)
        return acknowledged
      } catch (error) {
        if (issued) stop()
        audit('RECEIVER', releaseId, subject, issued ? 'UNKNOWN' : 'ABORTED',relation)
        throw error
      } finally {
        preparing = false
        if (pending) exit()
      }
    }
    const first = randomUUID()
    try {
      await prepare(first, 'OPEN', selected)
      authorized('OPEN', selected)
      return Object.freeze({ selected, scope, guard, deliver, finish,
        expiresAt, active: () => !blocked() && !state.aborted && state === active,
        beforeSeal: () => { check(!draining,denied); authorized('SEAL', selected) },
      })
    } catch {
      finish()
      audit('OPEN', first, subject, 'DENIED')
      throw new TraceError(denied)
    } finally { if (pending) exit() }
  }
  return Object.freeze({
    begin, stop, quiesce, blocked, inFlight: () => pending,
    sourcePermitted({ body }) {
      return !!active && epoch !== null && (!draining || body.action === 'release') &&
        !active.aborted && active.authorizing === hash(body)
        && clock() < Math.min(active.ticket.expiresAt, expiresAt)
    },
  })
}
