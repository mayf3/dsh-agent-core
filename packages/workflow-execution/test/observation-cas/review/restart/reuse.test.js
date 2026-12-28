import assert from 'node:assert/strict'
import test from 'node:test'
import { wakeDomainOwnerAssistanceInitial } from '../../../../../production-runtime/src/workflow/owner-assistance-followup.js'
import { INSTANCE, VISIT, fixture } from '../../fixture.js'
import { ownerAgent, poller, receipt } from '../mounted-fixture.mjs'
import { native, admit } from './native.mjs'

const { assistanceCaseId, ownerPrincipalId } = receipt
const requestId = 'wfassist-' + assistanceCaseId

async function reuse(router) {
  return wakeDomainOwnerAssistanceInitial({
    workflowInstanceId: INSTANCE, nodeVisitId: VISIT, assistanceCaseId, ownerPrincipalId,
    router, reason: 'ATTEMPTS_EXHAUSTED', pollerAgentId: poller,
    principalAccess: { handlers: { agent_resolve_principal: { resolve: async () => ({
      ok: true, result: { agentId: ownerAgent, principalId: ownerPrincipalId },
    }) } } },
  })
}

for (const mode of ['reservation', 'zero before', 'zero after']) {
  test('warm reuse never credits an unaccepted native turn / ' + mode, async t => {
    const { original } = await import('../exhausted-turn.mjs')
    const { turns } = await original(t, 'ended')
    function reserve() {
      const handle = turns.mintTurnExecution({ agentId: ownerAgent, processGeneration: 1, sessionId: 'main',
        callerCorrelation: { requestId } })
      if (mode === 'reservation') return
      turns.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'req-1-1', deadlineAtWallMs: Date.now() + 5000 })
      turns.settleDirect(handle, { outcome: 'not_admitted', outcomeEvidence: 'proven_zero_byte_rejection' })
    }
    let calls = 0
    if (mode !== 'zero after') reserve()
    const router = {
      resolveCallerCorrelation: key => turns.resolveCallerCorrelation(key),
      getTurnReconciliation: h => turns.getTurnReconciliation(h),
      deliver() { calls++; reserve(); throw new Error('zero bytes') },
    }
    assert.equal((await reuse(router)).ok, false)
    assert.equal((await reuse(router)).ok, false)
    assert.equal(calls, mode === 'zero after' ? 1 : 0)
  })
}

for (const side of ['pending', 'settled']) {
  test('the ordinary issuer and cold reader require the same affirmative receipt / ' + side, async t => {
    const fx = fixture()
    t.after(fx.cleanup)
    const pair = (await native(fx.dir))[side]
    assert.equal(await admit(pair), true)
    let calls = 0
    const router = {
      resolveCallerCorrelation: key => key.requestId === requestId ? pair[0] : undefined,
      getTurnReconciliation: h => h === pair[0].handle ? pair[1] : undefined,
      deliver() { calls++ },
    }
    assert.equal((await reuse(router)).reused, true)
    for (const override of [{ messageId: null }, { outcome: 'not_admitted' }, { deliveryOriginDigest: undefined },
      { promptWriteAttempted: false }, { admitted: false }, { settlementResult: 'rejected' },
      { callerCorrelation: { requestId, extra: true } }, { legacyFormat: true },
      { sessionId: 'other' }, { processGeneration: 55 }, { runtimeEpoch: 'other' }, { requestAdmission: 'denied' }]) {
      const saved = pair[1]
      pair[1] = { ...saved, snapshot: { ...saved.snapshot, ...override } }
      assert.equal((await reuse(router)).ok, false, Object.keys(override)[0])
      assert.equal(await admit(pair), false)
      pair[1] = saved
    }
    assert.equal(calls, 0)
  })
}
