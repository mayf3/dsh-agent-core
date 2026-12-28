// The held lock delays only the append. The HTTP fixture controls remote
// facts. Core still uses its real readers, release mount, Router and WAL.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createExecutionReceiptReader } from '../../../../../broker/src/transport/execution-receipt.js'
import { TurnReconciliationStore } from '../../../../../agent-router/src/reconciliation/store.js'
import { mountWorkflowExecutionRuntime } from '../../../../../production-runtime/src/workflow-execution-runtime.js'
import { ExecutionLedger } from '../../../../src/ledger.js'
import { readbackIdentity } from '../../../../src/recovery/readback-ledger.js'
import { AGENT, INSTANCE, INTENT, OWNER, T0, VISIT, detail, runEnded, snapshot } from '../../fixture.js'
import { original } from '../exhausted-turn.mjs'
import { ownerAgent, poller, receipt, command } from '../mounted-fixture.mjs'
import { native } from './native.mjs'

const requester = '626da717-8c0d-4539-8eed-559a65369cda'
const issuer = '75efaa71-3077-42dd-97a4-b42b4f310d17'
const { ownerPrincipalId, assistanceCaseId } = receipt
const key = 'wfassist-' + assistanceCaseId

async function prepare(t, source, withOrigin = true) {
  const { fx, attempt, turns } = await original(t, source)
  if (source === 'ended') await runEnded(fx.writer, attempt)
  if (source === 'review') {
    const ms = T0 + 104
    const writer = new ExecutionLedger({ dir: fx.dir, clock: () => ms })
    const [a] = await writer.snapshotFresh()
    assert.equal((await writer.recordReadback({ ...readbackIdentity(a), category: 'settlement',
      result: 'still_current', reason: 'unfinished_visit_recheck', failures: 0, retryDelayMs: 1, observedAtMs: ms,
      observationBaseline: { kind: 'late_current_read', observedAtMs: ms, version: 7,
        source: 'target_agent_instance_detail' } })).committed, true)
  }
  await native(fx.dir, turns, withOrigin)
  const brokerCredentialsFile = join(fx.dir, 'clients')
  writeFileSync(brokerCredentialsFile, JSON.stringify({ version: 1, credentials: {
    [poller]: { clientId: 'synthetic', clientSecret: 'synthetic' },
  } }))
  const payload = { reason: 'ATTEMPTS_EXHAUSTED', lastAttemptId: attempt.attemptId,
    dispatchIntentId: INTENT, attemptCount: 3 }
  const evidence = { ...payload, workflowInstanceId: INSTANCE, nodeVisitId: VISIT, idempotencyKey: command,
    requestedByPrincipalId: requester, workflowStateVersion: 8, eventSequence: 8, ownerPrincipalId, assistanceCaseId }
  return { fx, payload, evidence, brokerCredentialsFile }
}

async function pass({ fx, brokerCredentialsFile, evidence, payload }, cut = '', policies = '0000') {
  const trace = [], writes = []
  let owners = 0, grants = 0, reads = 0, policiesRead = 0, release
  function pause(stage) {
    if (cut !== stage && cut !== 'resume-' + stage) return
    runtime.engine.pauseAdmission('test')
    trace.push('pause')
    if (cut === 'resume-' + stage) runtime.engine.resumeAdmission()
  }
  const store = new TurnReconciliationStore({ persistenceFile: join(fx.dir, 'turns.json') })
  const issued = createExecutionReceiptReader({
    workflowOrigin: 'https://workflow.invalid', brokerAuthServiceOrigin: 'https://issuer.invalid',
    brokerCredentialsFile, fetchImpl: async (url, init) => {
      if (url.startsWith('https://issuer.invalid/')) return Response.json({ access_token: 'synthetic', expires_in: 300 })
      trace.push(init.method)
      if (init.method !== 'GET') writes.push('receipt')
      pause('lookup')
      return Response.json({ evidence: ['absent', 'older-miss'].includes(cut) ? null : evidence },
        { status: ['denied', 'older-denied'].includes(cut) ? 403 : 200, headers: { 'Cache-Control': 'no-store' } })
    },
  })
  const resolve = async ({ principalId }) => {
    let agentId = { [requester]: poller, [ownerPrincipalId]: ownerAgent, [OWNER]: AGENT }[principalId]
    if (principalId === requester) {
      trace.push('requester')
      if (cut === 'otherPoller') agentId = AGENT
    }
    if (principalId === ownerPrincipalId && ++grants === 4 && cut === 'otherOwner') agentId = AGENT
    return { ok: true, result: { principalId, agentId } }
  }
  const ownerView = async () => {
    owners++
    trace.push('owner' + owners)
    pause('owner' + owners)
    if (owners === 3 && cut.endsWith('lock')) {
      const token = await fx.writer.lock.acquire()
      release = new Promise((resolve, reject) => setTimeout(async () => {
        try {
          assert.equal(await fx.writer.lock.isHeldBy(token), true)
          pause('lock')
          await fx.writer.lock.release(token)
          resolve()
        } catch (e) { reject(e) }
      }, 50))
    }
    return { ok: true, result: {
      assistanceCaseId, workflowInstanceId: INSTANCE, nodeVisitId: VISIT, currentNodeVisitId: VISIT,
      status: 'OWNER_PENDING', workflowStateVersion: 8, request: { supportingPayload: { ...payload, source: 'execution_policy' } },
      requestedByPrincipalId: requester, requestCommandId: cut === 'changeCommand' && owners === 3 ? requester : issuer,
      decisionCohort: cut === 'changeCohort' && owners === 2 ? 'MANAGED' : 'LEGACY',
      escalatedByPrincipalId: null, escalation: null, resolvedByPrincipalId: null, resolution: null,
      resolvedAt: cut === 'closed' && owners === 3 ? 'closed' : null, escalatedAt: null, voidedAt: null,
    } }
  }
  const gateway = { async execute({ capabilityId, args }, { agentId }) {
    if (capabilityId === 'workflow_dispatch_intents') return { ok: true, result: { items: [] } }
    if (capabilityId === 'workflow_owner_obligation') {
      if (policies[policiesRead++] === '1') return { ok: true, result: { version: 1, workflowInstanceId: INSTANCE,
        managedKind: 'INTAKE', state: 'ACTIVE', currentNode: { nodeVisitId: VISIT } } }
      return { ok: false, error: { code: 'owner_obligation_not_managed' } }
    }
    if (capabilityId === 'workflow_instance_detail') {
      const v = cut.startsWith('older-') && trace.includes('GET') ? 7
        : ++reads === 4 && cut === 'changedVisit' ? 9 : 8
      return { ok: true, result: detail(v).body }
    }
    if (capabilityId === 'workflow_assistance_read' && agentId === ownerAgent && args.assistanceCaseId === assistanceCaseId) {
      return ownerView()
    }
    writes.push(capabilityId)
    return { ok: false, error: { code: 'unexpected' } }
  } }
  const router = {
    resolveCallerCorrelation(q) {
      if (q.requestId === key) {
        trace.push('by key')
        pause('key')
        if (cut === 'missing') return { state: 'never_existed' }
      }
      return store.resolveCallerCorrelation(q)
    },
    getTurnReconciliation(h) {
      const fact = store.getTurnReconciliation(h)
      if (fact.snapshot?.callerCorrelation?.requestId === key) {
        trace.push('by handle')
        if (cut === 'message') return { ...fact, snapshot: { ...fact.snapshot, messageId: 'other' } }
      }
      return fact
    },
    deliver() { writes.push('send') },
  }
  const runtime = mountWorkflowExecutionRuntime({
    ctx: new Map([['brokerGateway', gateway], ['workflowExecutionReceiptAccess', issued],
      ['agentPrincipalResolutionAccess', { handlers: { agent_resolve_principal: { resolve } } }]]),
    layout: { workflowExecutionDir: fx.dir }, router,
    config: { pollerAgentId: poller, dedicatedPollerEnabled: false, pollGovernEnabled: false,
      sessionMode: 'main', maxAttemptsPerVisit: 3, staleNoProgressThresholdMs: 1000, retryDelayMs: 50 },
    log: { log() {}, warn() {}, error() { writes.push('engine error') } },
  })
  try {
    if (cut === 'paused') runtime.engine.pauseAdmission('controlled')
    const result = cut === 'timer' ? await runtime.engine.reconcileOnce({ periodic: false }) : await runtime.engine.pollOnce()
    if (release) await release
    if (cut !== 'timer') assert.equal(result.ok, true)
    assert.deepEqual(writes, [])
    const { attempts, bytes } = await snapshot(fx.reader)
    const events = bytes.trim().split('\n').map(JSON.parse)
    assert.equal(events.filter(e => e.kind === 'attempt_planned').length, 3)
    const notices = events.filter(e => e.kind === 'escalation_requested')
    assert.equal(attempts[0].attemptId, payload.lastAttemptId)
    assert.equal(!!attempts[0].escalation, notices.length === 1)
    return { trace, count: notices.length, policiesRead }
  } finally { await runtime.engine.stop() }
}

const sequence = ['GET', 'owner1', 'requester', 'owner2', 'by key', 'by handle', 'owner3']
for (const source of ['ended', 'stale', 'review']) {
  test('reopen ' + source + ' after a denied read and again after one confirmation', async t => {
    const seed = await prepare(t, source)
    const denied = await pass(seed, 'denied')
    assert.deepEqual(denied.trace, ['GET'])
    assert.equal(denied.count, 0)
    const ok = await pass(seed)
    assert.deepEqual(ok.trace, sequence)
    assert.equal(ok.count, 1)
    const replay = await pass(seed)
    assert.deepEqual(replay.trace, [])
    assert.equal(replay.count, 1)
  })
}

for (const cut of ['otherPoller', 'otherOwner', 'absent', 'changeCohort', 'changeCommand', 'changedVisit',
  'message', 'missing', 'legacy', 'closed', 'paused', 'timer', 'older-match', 'older-miss', 'older-denied',
  'lookup', 'owner1', 'owner2', 'key', 'owner3', 'resume-owner3', 'lock', 'resume-lock']) {
  test('cold confirmation defers without redelivery / ' + cut, async t => {
    const seed = await prepare(t, 'ended', cut !== 'legacy')
    const { count, trace } = await pass(seed, cut)
    assert.equal(count, 0, trace.join(','))
    if (cut === 'timer' || cut === 'paused') assert.deepEqual(trace, [])
    else assert.equal(trace[0], 'GET')
    if (['lookup', 'owner1', 'owner2', 'key', 'owner3', 'resume-owner3', 'lock', 'resume-lock'].includes(cut)) {
      assert.equal(trace.at(-1), 'pause', trace.join(','))
      if (cut.startsWith('resume-')) assert.equal((await pass(seed)).count, 1)
    }
  })
}

for (const tuple of ['0000', '1111', '0001', '0100', '0111', '1110', '1000', '1011']) {
  test('policy observations cannot be joined by cap alone / ' + tuple, async t => {
    const result = await pass(await prepare(t, 'ended'), '', tuple)
    const expected = tuple === '0000' || tuple === '1111'
    assert.equal(result.count, expected ? 1 : 0)
    assert.equal(result.policiesRead, expected ? 4 : tuple.indexOf(tuple[0] === '1' ? '0' : '1') + 1)
  })
}
