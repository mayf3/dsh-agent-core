// Real reservation, ingress, correlation and turn completion. The only
// stand-in on the delivery path is the local child's IPC transport.
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { makeFx } from '../../../../../agent-router/test/helpers/fake-child.js'
import { createIngressDelivery } from '../../../../../agent-router/src/ingress-delivery.js'
import { TurnReconciliationStore } from '../../../../../agent-router/src/reconciliation/store.js'
import { createDeliveryWitness } from '../../../../../agent-router/src/conversation/delivery-witness.js'
import {
  initialWakeDigest, wakeDomainOwnerAssistanceInitial,
} from '../../../../../production-runtime/src/workflow/owner-assistance-followup.js'
import { hasAdmission } from '../../../../src/recovery/restart/admission.js'
import { ownerAgent, poller, receipt } from '../mounted-fixture.mjs'
import { INSTANCE, VISIT } from '../../fixture.js'

const { assistanceCaseId, ownerPrincipalId } = receipt
const payload = { workflowInstanceId: INSTANCE, nodeVisitId: VISIT, reason: 'ATTEMPTS_EXHAUSTED' }
const requestId = 'wfassist-' + assistanceCaseId
const expected = handle => initialWakeDigest({ handle, agentId: ownerAgent, poller, assistanceCaseId, payload })

export async function native(dir, store, bindOrigin = true) {
  const persistenceFile = join(dir, 'turns.json')
  store ??= new TurnReconciliationStore({ persistenceFile })
  const fx = makeFx({ reconciliationStore: store, agentId: ownerAgent, generation: 7,
    deadlines: { promptReceiptTimeoutMs: 3000, turnTimeoutMs: 5000 } })
  await fx.readyNow()
  const { bind, take } = createDeliveryWitness()
  const ingress = createIngressDelivery({
    log: { log() {}, error() {} }, reconciliationStore: store, takeDeliveryWitness: take,
    resolveAgentById: id => ({ id }), resolveAgentRef: id => ({ id }),
    workspaceBootstrap: { resolveWorkspace: () => dir },
    routeChain: { admitWithRouteChain(id, { sessionId, message, opts }) {
      assert.equal(id, ownerAgent)
      return fx.proc.deliver(sessionId, message, opts)
    } },
  })
  try {
    const resolve = async () => ({ ok: true, result: { principalId: ownerPrincipalId, agentId: ownerAgent } })
    const dispatch = wakeDomainOwnerAssistanceInitial({
      ...payload, assistanceCaseId, ownerPrincipalId, pollerAgentId: poller,
      bindDeliveryWitness: bindOrigin ? bind : undefined,
      principalAccess: { handlers: { agent_resolve_principal: { resolve } } },
      router: { deliver: ingress.deliver, resolveCallerCorrelation: key => store.resolveCallerCorrelation(key) },
    })
    await setImmediate()
    assert.equal(fx.writes.filter(x => x.method === 'session/prompt').length, 1)
    fx.respondTo('session/prompt', { messageId: 'm-1' })
    assert.equal((await dispatch).ok, true)
    const sample = source => {
      const a = source.resolveCallerCorrelation({ requestId })
      const b = source.getTurnReconciliation(a.handle)
      assert.deepEqual(a.snapshot, b.snapshot)
      assert.equal(a.snapshot.deliveryOriginDigest, bindOrigin ? expected(a.handle) : undefined)
      return structuredClone([a, b])
    }
    const pending = sample(store)
    fx.completeTurn('main', 'm-1', 'inert')
    const settled = sample(new TurnReconciliationStore({ persistenceFile }))
    assert.equal(pending[0].state, 'pending')
    assert.equal(settled[0].state, 'settled')
    return { pending, settled }
  } finally {
    ingress.dispose()
    fx.childExit()
  }
}

export function admit([a, b]) {
  return hasAdmission({
    resolveCallerCorrelation: q => q.requestId === requestId ? a : undefined,
    getTurnReconciliation: h => h === a?.handle ? b : undefined,
  }, assistanceCaseId, ownerAgent, expected)
}

// WorkflowRestart.sample uses these coordinates. Only the input facts
// change here. The Lean evaluator supplies the expected decision string.
export async function nativeSamples() {
  const dir = mkdtempSync(join(tmpdir(), 'reopened-'))
  try {
    const { pending, settled } = await native(dir)
    let results = ''
    for (let n = 0; n < 256; n++) {
      const [a, b] = structuredClone(n & 16 ? pending : settled)
      if (n & 4) b.snapshot.sessionId = 'other'
      if (n & 8) b.snapshot.messageId = 'm-2'
      if (!(n & 48)) for (const hit of [a, b]) hit.state = hit.snapshot.state = 'recovering'
      if ((n & 48) === 48) b.state = b.snapshot.state = 'settled'
      if (n & 64) for (const hit of [a, b]) hit.snapshot.messageId = null
      if (n & 128) for (const hit of [a, b]) hit.snapshot.promptWriteAttempted = false
      results += await admit([n & 1 ? null : a, n & 2 ? null : b]) ? '1' : '0'
    }
    return results
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
