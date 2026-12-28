// CTR-SRE-002 / WEC5 / CTR-EKRWAE-006. Real admission and durable ledger.
// Only the source, identity service and Router destination are synthetic.
import assert from 'node:assert/strict'
import { appendFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { TurnReconciliationStore } from '../../../../agent-router/src/reconciliation/store.js'
import { ExecutionLedger } from '../../../src/ledger.js'
import { AGENT, INSTANCE, INTENT, T0, VISIT, delivered, detail, engine, fixture,
  intent, ownerEvidence, runEnded } from '../fixture.js'

const due = async () => ({ ok: true, items: [intent()] })
const policy = async () => ({ managed: false, agentId: AGENT })

async function seed(fx, route) {
  if (route === 'ordinary') return
  if (route === 'Owner') {
    await runEnded(fx.writer, await delivered(fx.writer))
    const plan = await fx.writer.beginAttemptIfAbsent(intent(), undefined, undefined,
      () => ({ preDeliveryWorkflowStateVersion: 12, assistanceResume: ownerEvidence() }), () => true)
    assert.equal(plan.attempt.phase, 'planned')
    return plan.attempt
  }
  // The initial capture succeeds. Resolution fails only after planning.
  let count = 0
  fx.reader.resolveManagedAttempt = policy
  const first = engine(fx, { fetchDuePage: due, resolvePrincipalToAgent: async () => ++count === 1
    ? { ok: true, agentId: AGENT } : { ok: false, code: 'principal_not_mapped' } })
  try { assert.equal((await first.engine.pollOnce()).admissions[0].action, 'blocked') }
  finally { await first.engine.stop() }
  assert.deepEqual(first.calls.delivers, [])
  const [a] = await fx.writer.snapshotFresh()
  assert.equal(a.phase, 'resolution_blocked')
  return a
}

const samples = {
  exact() {},
  changed(d) { d.instance.workflow_state_version++ },
  missingVisit(d) { delete d.current_visit },
  missingPrincipal(d) { delete d.current_visit.assignee_principal_id },
  missingStatus(d) { delete d.instance.is_terminal },
  terminal(d) { d.instance.is_terminal = true },
  cancelled(d) { d.instance.cancelled = true },
  archived(d) { d.instance.archived_at = '2026-01-01' },
  successor(d) { d.current_visit.node_visit_id = d.current_node_visit_id = INTENT },
  foreign(d) { d.current_visit.workflow_instance_id = d.instance.workflow_instance_id = INTENT },
  reassigned(d) { d.current_visit.assignee_principal_id = INTENT },
  unsafe(d) { d.instance.workflow_state_version = Number.MAX_SAFE_INTEGER + 1 },
  restricted(d, b) { b.visibility = 'historical_participant' },
  throws() { throw new Error('offline') },
}

async function exercise(t, route, kind) {
  const fx = fixture()
  t.after(fx.cleanup)
  const before = await seed(fx, route)
  const pre = route === 'Owner' ? 12 : 7
  const sample = kind === 'exact' ? pre : kind === 'changed' ? pre + 1 : undefined
  const turns = new TurnReconciliationStore({ runtimeEpoch: 'probe' })
  const sent = [], trace = []
  const lock = () => {
    const s = statSync(join(fx.dir, 'attempts.lock'), { bigint: true, throwIfNoEntry: false })
    return s && [s.ino, s.birthtimeNs]
  }
  let awaitingReceipt = false
  function boot(age) {
    const reader = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + age,
      resolveManagedAttempt: policy, io: { appendFileSync(file, data) {
        appendFileSync(file, data)
        const event = JSON.parse(data)
        if (event.kind === 'delivery_started') trace.push([event.kind, lock()])
        if (event.kind === 'run_delivered') {
          trace.push([event.kind, lock(), event.workflowStateVersionAtDispatch])
          awaitingReceipt = false
        }
      } } })
    return engine({ ...fx, age, reader }, {
      config: { automaticRecoveryEnabled: true, staleNoProgressThresholdMs: 1000, retryDelayMs: 50,
        readbackRetryDelayMs: 50, readbackMaxDelayMs: 200 },
      fetchDuePage: due,
      resolveCallerCorrelation: q => turns.resolveCallerCorrelation(q),
      getTurnReconciliation: h => turns.getTurnReconciliation(h),
      deliverRun: async ({ agentId, requestId }) => {
        const handle = turns.mintTurnExecution({ agentId, processGeneration: 1, sessionId: 'main',
          callerCorrelation: { requestId } })
        turns.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'synthetic', deadlineAtWallMs: T0 + 5000 })
        turns.markPromptWriteAttempted(handle)
        sent.push({ agentId, requestId, handle })
        trace.push(['ack', lock()])
        awaitingReceipt = true
        return { ok: true, sessionId: 'main', reconciliationHandle: handle }
      },
      readInstanceDetail: async ({ agentId, workflowInstanceId }) => {
        const response = detail(pre)
        if (awaitingReceipt) {
          trace.push(['sample', lock(), agentId, workflowInstanceId])
          samples[kind](response.body.detail, response.body)
        }
        return response
      },
    })
  }
  const h = boot(200)
  try {
    if (route === 'manual') await h.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: 'SYNTHETIC' })
    else if (route === 'ordinary') await h.engine.pollOnce()
    else await h.engine.reconcileOnce()
  } finally { await h.engine.stop() }
  assert.equal(sent.length, 1)
  const [a] = await fx.writer.snapshotFresh()
  assert.equal(a.attemptId, before?.attemptId ?? sent[0].requestId)
  assert.equal(a.preDeliveryWorkflowStateVersion, pre)
  assert.equal(a.workflowStateVersionAtDispatch, sample)
  assert.deepEqual(sent[0], { agentId: AGENT, requestId: a.attemptId, handle: a.delivered?.reconciliationHandle })
  const held = trace[0][1]
  assert.ok(held)
  assert.deepEqual(trace, [['delivery_started', held], ['ack', held],
    ['sample', held, AGENT, INSTANCE], ['run_delivered', held, sample]])
  assert.deepEqual(h.calls.errors, [])

  if (!['exact', 'changed', 'throws'].includes(kind)) return
  // A successful turn without submission. Reopen the ledger on each pass.
  assert.equal(turns.settleDirect(sent[0].handle, { outcome: 'completed',
    outcomeEvidence: 'exact_turn_end_success', terminationEvidence: 'exact_terminal_then_idle' }).won, true)
  for (const age of [300, 600, 1400]) {
    const next = boot(age)
    try { await next.engine.pollOnce() } finally { await next.engine.stop() }
    assert.deepEqual(next.calls.errors, [])
    if (sent.length > 1) break
  }
  const [last] = await fx.writer.snapshotFresh()
  const retry = kind === 'exact' && route !== 'Owner'
  assert.equal(sent.length, retry ? 2 : 1)
  assert.equal(last.generation, a.generation + Number(retry))
  if (retry) assert.equal(last.previousAttemptId, a.attemptId)
  else assert.equal(last.workflowStateVersionAtDispatch, sample)
  if (kind === 'throws') {
    assert.equal(last.readback?.category, 'baseline')
    assert.equal(last.readback?.observationBaseline?.version, pre)
    assert.equal(last.readback?.businessOutcome, 'UNKNOWN')
  }
}

for (const route of ['ordinary', 'automatic', 'manual', 'Owner']) {
  for (const kind of Object.keys(samples)) test('dispatch sample / ' + route + ' / ' + kind, t => exercise(t, route, kind))
}
