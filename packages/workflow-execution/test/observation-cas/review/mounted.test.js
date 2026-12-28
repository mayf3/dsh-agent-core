// CTR-WEC1-004/005, Review.lean canOpen / canWake / canRecord.
// Reopen the WAL and HTTP transport on each pass. The source, gateway
// routing, identities and delivery target are synthetic. No service I/O.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import test from 'node:test'
import { TurnReconciliationStore } from '../../../../agent-router/src/reconciliation/store.js'
import { workflowExecutionEscalationManifest as manifest } from '../../../../broker/src/capabilities/workflow/dispatch.js'
import { createHttpTransport } from '../../../../broker/src/transport/http.js'
import { mountWorkflowExecutionRuntime } from '../../../../production-runtime/src/workflow-execution-runtime.js'
import {
  AGENT, INSTANCE, INTENT, OWNER, T0, VISIT, advance, delivered, detail, engine,
  fixture, intent, snapshot, staleInput,
} from '../fixture.js'

const poller = 'agt_test-poller'
const ownerAgent = 'agt_domain-owner'
const receipt = {
  escalated: true, workflowStateVersion: 8, eventSequence: 8,
  assistanceCaseId: '6d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e77',
  ownerPrincipalId: '7d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e88',
}
const command = createHash('sha256').update(JSON.stringify([
  'workflow.execution.exhausted.v1', 'synthetic', INSTANCE, VISIT, INTENT, 3,
])).digest('hex')

async function original(t, source) {
  const fx = fixture()
  t.after(fx.cleanup)
  const turns = new TurnReconciliationStore({
    runtimeEpoch: 'mount', persistenceFile: join(fx.dir, 'turns.json'),
  })
  const prior = await advance(fx.writer, await delivered(fx.writer))
  assert.ok((await fx.writer.recordStaleSuperseded(staleInput(prior))).committed)
  const { attempt } = await fx.writer.beginAttemptIfAbsent(intent(), (a, { recordDeliveryStarted }) => {
    recordDeliveryStarted()
    const handle = turns.mintTurnExecution({
      agentId: AGENT, processGeneration: 1, sessionId: 'main', callerCorrelation: { requestId: a.attemptId },
    })
    turns.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'synthetic', deadlineAtWallMs: T0 + 5000 })
    turns.markPromptWriteAttempted(handle)
    turns.settleDirect(handle, { outcome: 'completed',
      outcomeEvidence: 'exact_turn_end_success', terminationEvidence: 'exact_terminal_then_idle' })
    return { kind: 'run_delivered', agentId: AGENT, requestId: a.attemptId, sessionId: 'main',
      reconciliationHandle: handle, workflowStateVersionAtDispatch: 7 }
  }, () => true, async () => ({ preDeliveryWorkflowStateVersion: 7 }))
  assert.equal(attempt.generation, 3)
  const getTurnReconciliation = handle => turns.getTurnReconciliation(handle)
  const resolveCallerCorrelation = query => turns.resolveCallerCorrelation(query)
  if (source === 'stale') {
    // The cap was reached in an earlier pass. Only the later due path
    // sees the pre-existing superseded record.
    assert.ok((await fx.writer.recordStaleSuperseded(staleInput(attempt))).committed)
  }
  if (source === 'review') {
    // An earlier settlement read failed. Leave a real, due readback in
    // the WAL. Only the subsequent mounted consumer may initiate a notice.
    const lost = engine(fx, { getTurnReconciliation, resolveCallerCorrelation,
      readInstanceDetail: async () => ({ ok: false, code: 'unavailable' }) })
    await lost.engine.reconcileOnce()
    assert.equal(fx.reader.get(VISIT).readback.lastResult, 'scheduled')
    assert.deepEqual(lost.calls, { delivers: [], errors: [] })
  }
  return { fx, attempt, getTurnReconciliation, resolveCallerCorrelation }
}

function controlled(cut) {
  const slots = new Map()
  const writes = [], wakes = [], offered = [], violations = [], lookups = []
  const prospective = []
  let version = 7

  const resolve = async ({ principalId }, { callerAgentId }) => {
    if (callerAgentId !== poller || ![OWNER, receipt.ownerPrincipalId].includes(principalId)) {
      violations.push('wrong resolver identity')
      return { ok: false }
    }
    if (principalId === receipt.ownerPrincipalId) {
      lookups.push(version)
      if (cut === 'during lookup') version = 9
      return { ok: true, result: { agentId: cut === 'bad target' ? 'malformed' : ownerAgent } }
    }
    const changed = cut === 'before pass' || (cut === 'mapping changed' && lookups.length > 0)
    return { ok: true, result: { agentId: changed ? 'agt_new-assignee' : AGENT } }
  }
  const deliver = async ({ requestId, agentId, sessionMode }, { messageOrigin } = {}) => {
    wakes.push({ requestId, agentId, sessionMode, version,
      origin: messageOrigin?.kind, sender: messageOrigin?.sourceAgentId })
    if (cut === 'during wake') version = 9
    return { sessionId: 'main' }
  }
  function gateway() {
    const transport = createHttpTransport({
      credentialProvider: { getCredential: async () => ({ clientId: 'synthetic', clientSecret: 'synthetic' }) },
      authServiceOrigin: 'https://issuer.invalid',
      targets: [{ targetId: 'svc-workflow', allowedOrigin: 'https://workflow.invalid', audience: 'svc-workflow' }],
      fetchImpl: async (url, opts) => {
        if (String(url).startsWith('https://issuer.invalid/')) {
          return Response.json({ access_token: 'synthetic', token_type: 'Bearer', expires_in: 300 })
        }
        const key = new Headers(opts.headers).get('Idempotency-Key')
        writes.push({ key, version, url: String(url), method: opts.method, body: JSON.parse(opts.body) })
        // Like a completed command receipt, this is historical even after
        // an external resolution. Replays do not advance the source.
        if (slots.has(key)) return Response.json(slots.get(key))
        slots.set(key, receipt)
        version = 8
        if (cut === 'lost reply') throw new Error('response lost after commit')
        if (cut === 'before wake') version = 9
        return Response.json(receipt)
      },
    })
    return { async execute({ capabilityId, operation, args }, { agentId }) {
      const read = ['workflow_owner_obligation', 'workflow_instance_detail'].includes(capabilityId)
      if (read && cut === 'before pass' && agentId === 'agt_new-assignee') {
        prospective.push({ capabilityId, due: offered.length > 0 })
      } else if (agentId !== (read ? AGENT : poller)) violations.push('wrong caller for ' + capabilityId)
      if (read && args.workflowInstanceId !== INSTANCE) violations.push('wrong instance')
      if (capabilityId === 'workflow_dispatch_intents' && operation === 'list_ready') {
        if (version !== 8) offered.push(version)
        return { ok: true, result: { items: version === 8 ? [] : [{ ...intent(), readinessStatus: 'READY' }] } }
      }
      if (capabilityId === 'workflow_owner_obligation') {
        return { ok: false, error: { code: 'owner_obligation_not_managed' } }
      }
      if (capabilityId === 'workflow_instance_detail') return { ok: true, result: detail(version).body }
      if (capabilityId === manifest.id && operation === 'create') {
        const result = await transport.execute({ manifest, operation, args })
        return result.errorCode ? { ok: false, error: { code: result.errorCode } } : { ok: true, result }
      }
      violations.push(capabilityId)
      return { ok: false }
    } }
  }
  const mount = ({ fx, getTurnReconciliation, resolveCallerCorrelation }) => mountWorkflowExecutionRuntime({
    ctx: new Map([['brokerGateway', gateway()],
      ['agentPrincipalResolutionAccess', { handlers: { agent_resolve_principal: { resolve } } }]]),
    layout: { workflowExecutionDir: fx.dir },
    router: { getTurnReconciliation, resolveCallerCorrelation, deliver },
    config: { pollerAgentId: poller, dedicatedPollerEnabled: false, pollGovernEnabled: false,
      sessionMode: 'main', maxAttemptsPerVisit: 3, staleNoProgressThresholdMs: 1000, retryDelayMs: 50 },
    log: { log() {}, warn() {}, error() { violations.push('engine error') } },
  })
  return { writes, wakes, offered, violations, lookups, prospective, mount, resolveExternally() {
    assert.equal(version, 8)
    version = 9
  } }
}

const judgments = { ended: 'run_ended_no_submission', stale: 'stale_no_progress', review: 'settle_check_unavailable' }

for (const [source, judgment] of Object.entries(judgments)) {
  for (const cut of ['lost reply', 'before wake', 'during lookup', 'mapping changed', 'bad target', 'during wake', 'current']) {
    test('mounted exhaustion via ' + source + ' / ' + cut, async t => {
      const seed = await original(t, source)
      const service = controlled(cut)
      const { attempt, fx } = seed
      const wakeExpected = cut === 'during wake' || cut === 'current'
      const poll = async () => {
        const runtime = service.mount(seed)
        const summary = await runtime.engine.pollOnce()
        assert.equal(summary.ok, true)
        assert.deepEqual(summary.reconciled.quarantinedErrors, [])
        await runtime.engine.stop()
        const { attempts, bytes } = await snapshot(fx.reader)
        assert.equal(attempts.length, 1)
        const [latest] = attempts
        assert.equal(latest.judgment, judgment)
        assert.equal(latest.attemptId, attempt.attemptId)
        assert.equal(latest.generation, 3)
        if (source === 'review') assert.equal(latest.readback.businessOutcome, 'UNKNOWN')
        const events = bytes.trim().split('\n').map(JSON.parse)
        assert.equal(events.filter(e => e.kind === 'attempt_planned').length, 3)
        const records = events.filter(e => e.kind === 'escalation_requested')
        assert.deepEqual({
          commandsAt: service.writes.map(w => w.version),
          wakesAt: service.wakes.map(w => w.version),
          recorded: records.length,
        }, { commandsAt: [7], wakesAt: wakeExpected ? [8] : [], recorded: cut === 'current' ? 1 : 0 })
        assert.equal(latest.escalation?.lastAttemptId, cut === 'current' ? attempt.attemptId : undefined)
        assert.deepEqual(service.violations, [])
      }
      await poll()
      if (cut === 'current') await poll() // a confirmed handoff is durable across reopen
      if (cut === 'lost reply') {
        assert.equal(service.writes.length, 1)
        service.resolveExternally()
        await poll()
        assert.ok(service.offered.includes(9), 'the original visit must actually return to the ready feed')
      }
      assert.deepEqual(service.lookups, ['lost reply', 'before wake'].includes(cut) ? [] : [8])
      assert.deepEqual(service.writes, [{
        key: command, version: 7, method: 'POST',
        url: 'https://workflow.invalid/internal/v1/workflow-instances/' + INSTANCE + '/execution-escalations',
        body: { nodeVisitId: VISIT, reason: 'ATTEMPTS_EXHAUSTED', attemptCount: 3,
          lastAttemptId: attempt.attemptId, dispatchIntentId: INTENT },
      }])
      assert.deepEqual(service.wakes, wakeExpected ? [{
        requestId: 'wfassist-' + receipt.assistanceCaseId, agentId: ownerAgent,
        sessionMode: 'main', version: 8, origin: 'inter_agent', sender: poller,
      }] : [])
    })
  }
}

for (const source of Object.keys(judgments)) {
  for (const pass of ['reconcileOnce', 'pollOnce']) {
    test('identity changed before ' + pass + ' / ' + source, async t => {
      const seed = await original(t, source)
      const service = controlled('before pass')
      const runtime = service.mount(seed)
      try { await runtime.engine[pass]() } finally { await runtime.engine.stop() }
      // Only the settled ended turn can collect fresh Owner-resume
      // evidence for a possible new plan. A read cannot grant a permit.
      assert.deepEqual(service.prospective, pass === 'pollOnce' && source === 'ended' ? [
        { capabilityId: 'workflow_owner_obligation', due: true },
        { capabilityId: 'workflow_instance_detail', due: true },
      ] : [])
      assert.deepEqual([service.violations, service.lookups, service.writes, service.wakes], [[], [], [], []])
      const { attempts, bytes } = await snapshot(seed.fx.reader)
      assert.equal(attempts[0].attemptId, seed.attempt.attemptId)
      assert.equal(attempts[0].generation, 3)
      assert.equal(attempts[0].escalation, undefined)
      assert.equal(bytes.trim().split('\n').map(JSON.parse).filter(r => r.kind === 'attempt_planned').length, 3)
    })
  }
}
