// CTR-WEC1-005. One mounted engine, real broker transport and real
// Router correlation store. HTTP, roles and admission inputs are synthetic.
// The supplemental check uses the current Owner's authenticated detail.
import assert from 'node:assert/strict'
import test from 'node:test'
import { native } from './restart/native.mjs'
import { original } from './exhausted-turn.mjs'
import { poller, ownerAgent, receipt, command } from './mounted-fixture.mjs'
import { workflowExecutionEscalationManifest as manifest } from '../../../../broker/src/capabilities/workflow/dispatch.js'
import { createHttpTransport } from '../../../../broker/src/transport/http.js'
import { mountWorkflowExecutionRuntime } from '../../../../production-runtime/src/workflow-execution-runtime.js'
import {
  AGENT, INSTANCE, INTENT, OWNER, T0, VISIT, detail, intent, snapshot,
} from '../fixture.js'

// The POST is a command, including when its key is repeated. Retrying a
// notification must be possible without the visit ever appearing on due again.
const wakeId = 'wfassist-' + receipt.assistanceCaseId
const requestCommandId = '75efaa71-3077-42dd-97a4-b42b4f310d17'
const pollerPrincipal = '626da717-8c0d-4539-8eed-559a65369cda'

function hold(seed, cut) {
  const { attempt, fx, turns, getTurnReconciliation, resolveCallerCorrelation } = seed
  const postBody = { nodeVisitId: VISIT, reason: 'ATTEMPTS_EXHAUSTED', attemptCount: 3,
    lastAttemptId: attempt.attemptId, dispatchIntentId: INTENT }
  let pass = 0, version = 7, revoked = false
  const writes = [], reads = [], wakes = [], violations = [], lookup = [], hidden = []
  const decline = code => ({ ok: false, error: { code } })
  function ownerView() {
    if (revoked || (pass > 0 && cut === 'replaced')) return decline('assistance_case_not_found_or_not_visible')
    const record = {
      assistanceCaseId: receipt.assistanceCaseId, workflowInstanceId: INSTANCE,
      requestCommandId, decisionCohort: 'LEGACY', nodeVisitId: VISIT, currentNodeVisitId: VISIT,
      domainId: 'b2266a4b-2495-4c7f-872c-db1c67bbe932', definitionKey: 'pair',
      node: { nodeId: 'c8d84f08-ab7c-4e33-95f4-91482a2ba37f', nodeKey: 'check', displayName: 'Check' },
      requestedByPrincipalId: pollerPrincipal, status: 'OWNER_PENDING', workflowStateVersion: version,
      request: { message: 'Execution policy assistance (ATTEMPTS_EXHAUSTED) on the current node visit — Domain Owner attention required',
        supportingPayload: { source: 'execution_policy', reason: postBody.reason,
          attemptCount: 3, lastAttemptId: attempt.attemptId, dispatchIntentId: INTENT } },
      createdAt: '2026-09-09T01:00:00Z', escalatedByPrincipalId: null, escalation: null,
      resolvedByPrincipalId: null, resolution: null, resolvedAt: null, escalatedAt: null, voidedAt: null,
    }
    if (pass > 0) {
      if (cut === 'closed') record.status = 'RESOLVED'
      if (cut === 'opposing followup') record.ownerFollowup = { ownerPrincipalId: pollerPrincipal }
      if (cut === 'other access') record.currentAccess = 'requester'
      if (cut === 'denied access') record.ownerGrant = false
      if (cut === 'lost authority') record.ownerFollowupGap = { kind: 'AUTHORITY_MISSING' }
      if (cut === 'resolved timestamp') record.resolvedAt = record.createdAt
      if (cut === 'other case') record.assistanceCaseId = requestCommandId
      if (cut === 'wrong intent') record.request.supportingPayload.dispatchIntentId = requestCommandId
      if (cut === 'wrong attempt') record.request.supportingPayload.lastAttemptId = 'other'
      if (cut === 'redacted') {
        delete record.requestCommandId
        delete record.decisionCohort
      }
    }
    return { ok: true, result: record }
  }
  const resolve = async ({ principalId }, { callerAgentId }) => {
    if (callerAgentId !== poller || ![OWNER, receipt.ownerPrincipalId, pollerPrincipal].includes(principalId)) {
      violations.push('unexpected principal resolution')
      return decline('unavailable')
    }
    if (principalId === pollerPrincipal) {
      if (cut === 'withdrawn during lookup') revoked = true
      return { ok: true, result: { principalId, agentId: cut === 'wrong requester' ? 'agt_elsewhere' : poller } }
    }
    if (principalId === OWNER) return { ok: true, result: { principalId, agentId: AGENT } }
    lookup.push(pass)
    if (pass === 0 && !['current', 'router'].includes(cut)) return decline('unavailable')
    return { ok: true, result: { principalId, agentId: ownerAgent } }
  }
  const admit = (agentId = ownerAgent) => {
    const handle = turns.mintTurnExecution({ agentId, processGeneration: 1, sessionId: 'main',
      callerCorrelation: { requestId: wakeId } })
    turns.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'owner', deadlineAtWallMs: Date.now() + 300000 })
    return { sessionId: 'main', reconciliationHandle: handle }
  }
  const deliver = async ({ requestId, agentId, sessionMode }, { messageOrigin } = {}) => {
    wakes.push(pass)
    if (requestId !== wakeId || agentId !== ownerAgent || sessionMode !== 'main' ||
      messageOrigin?.kind !== 'inter_agent' || messageOrigin?.sourceAgentId !== poller) {
      violations.push('wrong Router command')
      throw new Error('forbidden')
    }
    if (pass === 0 && cut === 'router') throw new Error('unavailable before admission')
    if (cut === 'withdrawn during admission') revoked = true
    return { ...admit(), accepted: true, messageId: 'm-1' }
  }
  const transport = createHttpTransport({
    credentialProvider: { getCredential: async () => ({ clientId: 'synthetic', clientSecret: 'synthetic' }) },
    authServiceOrigin: 'https://issuer.invalid',
    targets: [{ targetId: 'svc-workflow', allowedOrigin: 'https://workflow.invalid', audience: 'svc-workflow' }],
    fetchImpl: async (url, opts) => {
      if (String(url).startsWith('https://issuer.invalid/')) {
        return Response.json({ access_token: 'synthetic', token_type: 'Bearer', expires_in: 300 })
      }
      writes.push({ key: new Headers(opts.headers).get('Idempotency-Key'), version, method: opts.method,
        url: String(url), body: JSON.parse(opts.body) })
      version = 8
      return Response.json(receipt)
    },
  })
  const gateway = { async execute({ capabilityId, operation, args }, { agentId }) {
    if (capabilityId === 'workflow_assistance_read' && operation === 'detail') {
      reads.push(pass)
      if (args.assistanceCaseId !== receipt.assistanceCaseId || agentId !== ownerAgent) {
        violations.push('wrong assistance reader or case')
        return decline('forbidden')
      }
      return ownerView()
    }
    const read = ['workflow_owner_obligation', 'workflow_instance_detail'].includes(capabilityId)
    if (agentId !== (read ? AGENT : poller)) violations.push('wrong principal for ' + capabilityId)
    if (read && args.workflowInstanceId !== INSTANCE) violations.push('wrong instance')
    if (capabilityId === 'workflow_dispatch_intents' && operation === 'list_ready') {
      if (version !== 7) hidden.push(pass)
      return { ok: true, result: { items: version === 7 ? [{ ...intent(), readinessStatus: 'READY' }] : [] } }
    }
    if (capabilityId === 'workflow_owner_obligation') return decline('owner_obligation_not_managed')
    if (capabilityId === 'workflow_instance_detail') return { ok: true, result: detail(version).body }
    if (capabilityId === manifest.id && operation === 'create') {
      const result = await transport.execute({ manifest, operation, args })
      return result.errorCode ? decline(result.errorCode) : { ok: true, result }
    }
    violations.push('unsupported ' + capabilityId)
    return decline('forbidden')
  } }
  const runtime = mountWorkflowExecutionRuntime({
    ctx: new Map([['brokerGateway', gateway], ['agentPrincipalResolutionAccess',
      { handlers: { agent_resolve_principal: { resolve } } }]]),
    layout: { workflowExecutionDir: fx.dir }, router: { getTurnReconciliation, resolveCallerCorrelation, deliver },
    config: { pollerAgentId: poller, dedicatedPollerEnabled: false, pollGovernEnabled: false,
      sessionMode: 'main', maxAttemptsPerVisit: 3, staleNoProgressThresholdMs: 1000, retryDelayMs: 50 },
    log: { log() {}, warn() {}, error() { violations.push('engine error') } },
  })
  async function poll(n) {
    pass = n
    if (n === 2 && cut === 'closed') version = 9
    if (n === 2 && cut === 'outbox') await native(fx.dir, turns)
    if (n === 2 && cut === 'wrong target') admit('agt_elsewhere')
    const summary = await runtime.engine.pollOnce()
    assert.equal(summary.ok, true)
    assert.deepEqual(summary.reconciled.quarantinedErrors, [])
    assert.deepEqual(violations, [])
    assert.deepEqual(writes, [{ key: command, version: 7, method: 'POST',
      url: 'https://workflow.invalid/internal/v1/workflow-instances/' + INSTANCE + '/execution-escalations',
      body: postBody }], 'only the original escalation command')
    const { attempts, bytes } = await snapshot(fx.reader)
    assert.equal(attempts.length, 1)
    const [a] = attempts
    assert.equal(a.attemptId, attempt.attemptId)
    assert.equal(a.generation, 3)
    const events = bytes.trim().split('\n').map(JSON.parse)
    assert.equal(events.filter(e => e.kind === 'attempt_planned').length, 3)
    const notices = events.filter(e => e.kind === 'escalation_requested')
    if (notices.length) {
      assert.equal(a.escalation.reason, 'ATTEMPTS_EXHAUSTED')
      assert.equal(a.escalation.lastAttemptId, attempt.attemptId)
      assert.equal(a.escalation.attemptCount, 3)
      assert.equal(a.escalation.dispatchIntentId, INTENT)
    }
    return notices.length
  }
  return { runtime, poll, wakes, reads, lookup, hidden }
}

for (const source of ['ended', 'stale', 'review']) {
  for (const cut of ['current', 'resolver', 'router', 'outbox', 'closed', 'replaced', 'redacted',
    'withdrawn during lookup', 'withdrawn during admission', 'opposing followup', 'other access', 'denied access', 'lost authority', 'resolved timestamp',
    'other case', 'wrong intent', 'wrong attempt', 'wrong target', 'wrong requester']) {
    test('mounted original Owner wake / ' + source + ' / ' + cut, async t => {
      let service
      t.after(async () => { await service?.runtime.engine.stop() })
      const seed = await original(t, source)
      let now = T0 + 1000000
      t.mock.method(Date, 'now', () => now)
      service = hold(seed, cut)
      const { poll, lookup, wakes, reads, hidden } = service
      const first = cut === 'current' ? 1 : 0
      assert.equal(await poll(0), first)
      assert.ok(lookup.includes(0), 'first pass must open the case and attempt Owner resolution')
      const firstLookups = lookup.length
      assert.deepEqual(wakes, ['router', 'current'].includes(cut) ? [0] : [])
      assert.equal(await poll(1), first)
      assert.equal(lookup.length, firstLookups, 'no retry before the readback delay')
      now += 30001
      const expected = ['current', 'router', 'resolver', 'outbox'].includes(cut) ? 1 : 0
      assert.equal(await poll(2), expected, 'recheck the same open case despite its absence from due')
      assert.ok(hidden.includes(2))
      assert.deepEqual(wakes, cut === 'router' ? [0, 2] : ['resolver', 'withdrawn during admission'].includes(cut) ? [2] : cut === 'current' ? [0] : [])
      if (!['current', 'closed', 'wrong target'].includes(cut)) {
        assert.ok(reads.includes(2), 'negative controls must reach Owner-only GET')
      }
      if (cut === 'withdrawn during lookup') assert.deepEqual(reads, [2, 2])
      if (cut === 'withdrawn during admission') assert.deepEqual(reads, [2, 2, 2])
      const before = [lookup.length, reads.length, wakes.length]
      assert.equal(await poll(3), expected)
      assert.deepEqual([lookup.length, reads.length, wakes.length], before, 'no spin')
      if (expected) {
        now += 90000
        assert.equal(await poll(4), 1)
        assert.deepEqual([lookup.length, reads.length, wakes.length], before, 'no action after confirmation')
      }
    })
  }
}
