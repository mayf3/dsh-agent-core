import assert from 'node:assert/strict'
import { ExecutionLedger } from '../../src/ledger.js'
import {
  AGENT, INSTANCE, T0, VISIT, advance, delivered, detail, engine, fixture, intent,
} from '../observation-cas/fixture.js'

export const receipt = {
  ok: true, escalated: true, workflowStateVersion: 8, eventSequence: 9,
  assistanceCaseId: '6d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e77',
  ownerPrincipalId: '7d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e88',
}

export const admitted = {
  ok: true, ownerAgentId: 'agt_owner-agent', requestId: 'wfassist-' + receipt.assistanceCaseId,
  ownerPrincipalId: receipt.ownerPrincipalId, assistanceCaseId: receipt.assistanceCaseId,
}

export async function interrupted(t, count = 3) {
  const fx = fixture()
  t.after(fx.cleanup)
  let attempt = await delivered(fx.writer)
  for (let i = 1; i < count; i++) attempt = await advance(fx.writer, attempt)
  let version = 7
  let now = T0 + 10
  const clock = () => now
  const notices = [], deliveries = [], errors = []
  const config = { readbackRetryDelayMs: 10, readbackMaxDelayMs: 40, retryDelayMs: 10 }
  const options = {
    clock, config,
    log: { error: text => errors.push(text) },
    fetchDuePage: async () => ({ ok: true, items: [intent()] }),
    readInstanceDetail: async request => {
      assert.equal(request.agentId, AGENT)
      assert.equal(request.workflowInstanceId, INSTANCE)
      return detail(version)
    },
    deliverRun: async request => { deliveries.push(request); return { ok: false } },
    escalateAttemptLimit: async (request, validate) => {
      notices.push(request)
      version = 8
      return await validate({ ...receipt }) ? { ...admitted } : { ok: false }
    },
  }
  const open = (overrides = {}, policy) => {
    const ledger = new ExecutionLedger({ dir: fx.dir, clock, resolveManagedAttempt: policy })
    return { ledger, ...engine(fx, { ledger, ...options, ...overrides }) }
  }
  const lost = open({ readInstanceDetail: async () => ({ ok: false, code: 'unavailable' }) })
  await lost.engine.reconcileOnce()
  assert.equal(lost.ledger.get(VISIT).judgment, 'settle_check_unavailable')
  assert.equal(lost.ledger.get(VISIT).readback.lastResult, 'scheduled')
  assert.deepEqual([notices, deliveries, errors], [[], [], []])
  const tick = (ms = 10) => { now += ms }
  tick()
  return { open, notices, deliveries, errors, attempt, tick, clock }
}
