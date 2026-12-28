// Exercise the actual recovery entry points and on-disk replay. Only
// external identity, service reads, model availability and sends are local.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { ExecutionLedger } from '../../../src/ledger.js'
import { fixture, intent, engine, T0, VISIT, AGENT, detail, ownerEvidence, runEnded, delivered } from '../fixture.js'

const other = 'agt_replacement'
const due = async () => ({ ok: true, items: [intent()] })
async function planned(t) {
  const fx = fixture()
  t.after(fx.cleanup)
  await runEnded(fx.writer, await delivered(fx.writer))
  const { attempt } = await fx.writer.beginAttemptIfAbsent(intent(), undefined, undefined,
    () => ({ preDeliveryWorkflowStateVersion: 12, assistanceResume: ownerEvidence() }), () => true)
  assert.equal(attempt.generation, 2)
  const rows = () => readFileSync(fx.writer.eventsFile, 'utf8').trim().split('\n').map(JSON.parse)
  function boot(agent = AGENT, overrides = {}, age = 100) {
    const reader = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + age,
      resolveManagedAttempt: async () => ({ managed: false, agentId: agent }) })
    return engine({ ...fx, reader, age }, { fetchDuePage: due, readInstanceDetail: async () => detail(12),
      resolvePrincipalToAgent: async () => ({ ok: true, agentId: agent }), ...overrides })
  }
  const rewrite = events => writeFileSync(fx.writer.eventsFile, events.map(x => JSON.stringify(x)).join('\n') + '\n')
  return { fx, rows, rewrite, boot, attempt }
}

for (const scenario of ['unchanged', 'wrong-key', 'other-actor', 'correlation-changed', 'different-policy']) {
  test('interrupted Owner plan uses only the verified request and actor: ' + scenario, async t => {
    const { fx, rows, rewrite, boot, attempt } = await planned(t)
    if (scenario === 'wrong-key') {
      const events = rows()
      events.at(-1).attemptId = 'wfeat-000000000000000000000000'
      rewrite(events)
    }
    let n = 0, correlations = 0
    const h = boot(scenario === 'different-policy' ? other : AGENT, {
      resolvePrincipalToAgent: async () => ({ ok: true, agentId: ++n > 1 && scenario === 'other-actor' ? other : AGENT }),
      resolveCallerCorrelation: () => (++correlations > 1 && scenario === 'correlation-changed')
        ? { state: 'pending' } : { state: 'never_existed' },
    })
    await h.engine.reconcileOnce()
    await h.engine.stop()
    const [current] = await fx.writer.snapshotFresh()
    const ok = scenario === 'unchanged'
    assert.deepEqual(h.calls.errors, [])
    assert.deepEqual(h.calls.delivers.map(d => [d.agentId, d.requestId]), ok ? [[AGENT, attempt.attemptId]] : [])
    assert.equal(current.generation, 2)
    if (!ok) assert.equal(current.judgment, 'delivery_unverified')
    assert.equal(rows().filter(x => x.kind === 'delivery_started').length, ok ? 2 : 1)
  })
}

for (const changed of [false, true]) {
  test('dependency hold survives another lookup failure and a restart, changed actor=' + changed, async t => {
    const { fx, rows, boot, attempt } = await planned(t)
    const original = boot(AGENT, { checkModel: () => ({ ready: false }) })
    await original.engine.reconcileOnce()
    await original.engine.stop()
    assert.deepEqual(original.calls.delivers, [])
    assert.equal(rows().at(-1).blockedAgentId, AGENT)
    await fx.writer.recordResolutionBlocked({ nodeVisitId: VISIT, code: 'principal_not_mapped' })
    const next = boot(changed ? other : AGENT, { checkModel: () => ({ ready: true }),
      config: { automaticRecoveryEnabled: true } }, 60_000)
    await next.engine.reconcileOnce()
    await next.engine.stop()
    assert.deepEqual(next.calls.errors, [])
    const [a] = await fx.writer.snapshotFresh()
    assert.equal(a.attemptId, attempt.attemptId)
    assert.equal(a.generation, 2)
    assert.deepEqual(next.calls.delivers.map(d => [d.requestId, d.agentId]), changed ? [] : [[attempt.attemptId, AGENT]])
    assert.equal(rows().filter(x => x.kind === 'delivery_started').length, changed ? 1 : 2)
    if (changed) assert.equal(a.phase, 'resolution_blocked')
  })
}
