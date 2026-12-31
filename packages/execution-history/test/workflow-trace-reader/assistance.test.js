import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildFixtureRoot, destroyFixtureRoot } from '../fixtures.js'
import { legacyHistory } from '../../src/workflow-trace-reader/legacy.js'
import { inspectInterventionCut } from '../../src/workflow-trace-validation/assistance.js'
import { attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'

const workflowInstanceId = randomUUID()
const actor = randomUUID(), resolver = randomUUID(), visit = randomUUID()
const root = { workflowInstanceId, nodeVisitId: visit, dispatchIntentId: randomUUID(), ownerPrincipalId: actor }
const assistanceCaseId = randomUUID()
const prev = attemptIdFor(visit, 1)
function fixture(system = false) {
  const service = (event_type, n, previousStatus, newStatus) => ({
    workflow_instance_id: workflowInstanceId, actor_principal_id: n < 3 ? actor : resolver,
    event_id: randomUUID(), command_id: randomUUID(), event_type, source_node_visit_id: visit,
    target_node_visit_id: visit, event_sequence: n, new_workflow_state_version: n, old_workflow_state_version: n - 1,
    event_data: { assistanceCaseId, previousStatus, newStatus, private: 'never-copy' },
  })
  const timeline = [
    service('INSTANCE_CREATED', 1),
    service('ASSISTANCE_REQUESTED', 2, null, 'OWNER_PENDING'),
    service('ASSISTANCE_ESCALATED_TO_HUMAN', 3, 'OWNER_PENDING', 'HUMAN_REQUIRED'),
    service('ASSISTANCE_RESOLVED', 4, 'HUMAN_REQUIRED', 'RESOLVED'),
  ]
  const proof = { ...root, activationState: 'ACTIVE', workflowStateVersion: 4, assistanceCaseId,
    requestEventSequence: 2, resolutionEventSequence: 4, requesterPrincipalId: actor, resolverPrincipalId: resolver,
    ingress: system ? 'execution_policy' : 'assignee', reason: system ? 'ATTEMPTS_EXHAUSTED' : null,
    lastAttemptId: system ? prev : null }
  const plan = { ...root, kind: 'attempt_planned', preDeliveryWorkflowStateVersion: 1, attemptId: prev }
  const resume = { ...plan, preDeliveryWorkflowStateVersion: 4, attemptId: attemptIdFor(visit, 2), generation: 2,
    previousAttemptId: prev, retryReason: 'owner_assistance_resolved', assistanceResume: proof }
  const escalation = { workflowInstanceId, nodeVisitId: visit, dispatchIntentId: root.dispatchIntentId,
    kind: 'escalation_requested', reason: proof.reason, lastAttemptId: prev, attemptCount: 1 }
  const ledger = system ? [plan, escalation, resume] : [plan, resume]
  const instance = { workflow_instance_id: workflowInstanceId, workflow_state_version: 4, domain_id: randomUUID() }
  const agentId = `agt_${randomUUID()}`
  async function read(allow = () => true) {
    // Reverse physical order, identical times and separate pages rule out timestamp joins.
    const rows = [{ source: 'svc_detail', kind: 'svc_instance', data: { detail: { instance } } },
      ...timeline.map(data => ({ source: 'svc_timeline', kind: 'svc_' + data.event_type, data })),
      ...ledger.map(data => ({ source: 'attempts_ledger', kind: 'attempt_' + data.kind, data })),
    ].reverse().map(e => ({ ...e, atMs: 1000 }))
    const reader = legacyHistory({
      agentId, authorize: allow, svcRequest() { assert.fail('unexpected extra read') },
      query: async ({ cursor, args, viewer, root }) => {
        assert.equal(viewer.audit, false)
        const offset = Number(cursor ?? 0)
        return { ok: true, result: { viewer: { agentId: viewer.agentId, scope: 'self' },
          queryRoot: { root, ...args }, totalRecords: rows.length, timeline: rows.slice(offset, offset + 2),
          reportId: 'immutable-report', nextCursor: offset + 2 < rows.length ? String(offset + 2) : undefined } }
      },
    })
    return reader({ workflowInstanceId })
  }
  return { read, timeline, ledger, instance, proof, resume, escalation }
}

function extendToThird(f) {
  const attemptId = attemptIdFor(visit, 2)
  f.ledger.splice(1, 0, { ...f.ledger[0], attemptId, generation: 2, retryReason: 'stale_no_progress' })
  Object.assign(f.resume, { previousAttemptId: attemptId, generation: 3, attemptId: attemptIdFor(visit, 3) })
  Object.assign(f.escalation, { lastAttemptId: attemptId, attemptCount: 2 })
  f.proof.lastAttemptId = attemptId
}

test('complete first, stale retry and recovery generations bind despite reversed pages', async () => {
  const f = fixture(true)
  extendToThird(f)
  const result = await f.read()
  assert.deepEqual(result.assistance, [{ request: 6, escalation: 5, resolution: 4,
    previousPlan: 2, executionEscalation: 1, resumePlan: 0 }])
  assert.deepEqual(result.coverage.gaps, ['LEGACY_UNSEALED'])
})

for (const system of [false, true]) {
  test('authorized partial read joins exact request, escalation, resolution and plan, policy=' + system, async () => {
    const result = await fixture(system).read()
    const n = system ? 3 : 2
    assert.deepEqual(result.assistance, [{ request: n + 2, escalation: n + 1, resolution: n,
      previousPlan: n - 1, resumePlan: 0, ...(system ? { executionEscalation: 1 } : {}) }])
    assert.equal(result.observations[0].kind, 'attempt_attempt_planned')
    assert.equal(result.coverage.complete, false)
    assert.equal(result.coverage.denominatorKnown, false)
    assert.equal(result.coverage.businessOutcome, 'UNKNOWN')
    assert.deepEqual(result.coverage.gaps, ['LEGACY_UNSEALED'])
    for (const raw of ['never-copy', assistanceCaseId, actor, resolver, prev, visit, workflowInstanceId]) {
      assert.ok(!JSON.stringify(result).includes(raw))
    }
  })
}
test('open, escalated and resolved cases have no inferred recovery', async () => {
  for (const n of [2, 3, 4]) {
    const f = fixture()
    f.timeline.length = n
    f.instance.workflow_state_version = n
    f.ledger.pop()
    const [links] = (await f.read()).assistance
    assert.equal('escalation' in links, n >= 3)
    assert.equal('resolution' in links, n === 4)
    assert.equal('resumePlan' in links, false)
  }
})
for (const [name, mutate] of Object.entries({
  'wrong case': f => { f.proof.assistanceCaseId = randomUUID() },
  'wrong visit': f => { f.timeline[2].target_node_visit_id = randomUUID() },
  'wrong instance': f => { f.timeline[1].workflow_instance_id = randomUUID() },
  'wrong predecessor': f => { f.resume.previousAttemptId = 'unbound' },
  'wrong intent': f => { f.ledger[0].dispatchIntentId = randomUUID() },
  'wrong generation': f => { f.resume.generation++ },
  'missing g1 before g2 to g3': f => { extendToThird(f); f.ledger.shift() },
  'missing intermediate generation': f => { extendToThird(f); f.ledger.splice(1, 1) },
  'earlier owner changes': f => { extendToThird(f); f.ledger[0].ownerPrincipalId = randomUUID() },
  'earlier intent changes': f => { extendToThird(f); f.ledger[0].dispatchIntentId = randomUUID() },
  'wrong stale predecessor': f => { extendToThird(f); f.ledger[1].previousAttemptId = f.resume.attemptId },
  'later conflicting intent': f => f.ledger.push({ ...f.ledger[0], dispatchIntentId: randomUUID(),
    attemptId: attemptIdFor(visit, 3), generation: 3, retryReason: 'stale_no_progress', preDeliveryWorkflowStateVersion: 4 }),
  'wrong escalation count': f => { f.escalation.attemptCount = 8 },
  'absent escalation count': f => { delete f.escalation.attemptCount },
  'wrong resolver': f => { f.proof.resolverPrincipalId = actor },
  'missing escalation': f => { f.ledger.splice(1, 1) },
  'policy escalation conflict': f => { f.escalation.reason = 'mismatch' },
  'repeated receipt': f => { f.ledger.push(f.resume) },
  'conflicting event': f => { f.timeline[2].command_id = f.timeline[1].command_id },
  'missing page': f => { f.timeline.splice(2, 1) },
  'stale detail': f => { f.instance.workflow_state_version++ },
  'wrong status': f => { f.timeline[3].event_data.previousStatus = 'OWNER_PENDING' },
})) {
  test('no forged link on ' + name, async () => {
    const f = fixture(true)
    mutate(f)
    const result = await f.read()
    assert.equal(result.assistance, undefined)
    assert.ok(result.coverage.gaps.includes('ASSISTANCE_CHAIN_INCOMPLETE'))
    assert.equal(result.coverage.complete, false)
  })
}
test('authorization revoked at the release gate denies even a matching chain', async () => {
  let checks = 0
  await assert.rejects(fixture(true).read(() => ++checks <= 4), /NOT_FOUND_OR_DENIED/)
  assert.equal(checks, 5)
})

test('managed cut checks material coordinates independently and never seals an Owner plan as FULL', () => {
  const { timeline, ledger, instance } = fixture(true)
  const definitionVersionId = randomUUID()
  const events = timeline.map(e => ({ stage: 'COMMITTED', EVENT: e,
    INSTANCE: { ...instance, workflow_state_version: e.event_sequence, definition_version_id: definitionVersionId },
    native: { eventType: e.event_type, eventId: e.event_id, commandId: e.command_id,
      eventSequence: String(e.event_sequence), nodeVisitId: visit, definitionVersionId,
      workflowStateVersion: String(e.new_workflow_state_version) } }))
  const attempts = ledger.map(e => ({ stage: 'LEDGER', LEDGER: e, native: { eventType: e.kind,
    ...(e.kind === 'attempt_planned' ? { generation: String(e.generation ?? 1), ownerPrincipalId: e.ownerPrincipalId } : {}),
    attemptId: e.attemptId, dispatchIntentId: e.dispatchIntentId, nodeVisitId: e.nodeVisitId } }))
  const facts = rows => ({ select: () => rows, json: (row, stage) => row[stage] })
  const inspect = () => inspectInterventionCut(facts(events), facts(attempts), workflowInstanceId, instance.domain_id)
  const result = inspect()
  assert.equal(result.complete, false)
  assert.equal(result.gap, 'UNFENCED_ROUTE')
  assert.deepEqual(result.assistance, [{ request: 1, escalation: 2, resolution: 4, previousPlan: 5,
    executionEscalation: 6, resumePlan: 7 }])
  for (const [index, key, bad] of [[2, 'attemptId', prev], [0, 'generation', '2'], [2, 'generation', undefined],
    [0, 'ownerPrincipalId', randomUUID()], [2, 'ownerPrincipalId', undefined], [1, 'generation', '1']]) {
    const native = attempts[index].native
    const original = native[key]
    native[key] = bad
    assert.throws(inspect, /ATTEMPT_MISMATCH/)
    native[key] = original
  }
  events[3].native.commandId = randomUUID()
  assert.throws(inspect, /ATTEMPT_MISMATCH/)
  assert.equal(inspectInterventionCut(facts(events.slice(0, 1)), facts([]), workflowInstanceId, instance.domain_id), undefined)
})

test('real history adapter uses the existing viewer, Svc timeline and original WAL with no new reads', async t => {
  const files = buildFixtureRoot()
  t.after(() => destroyFixtureRoot(files))
  const { timeline, ledger, instance } = fixture(true)
  const paths = files.paths
  const agentId = `agt_${randomUUID()}`
  writeFileSync(join(paths.workflowExecutionDir, 'attempts.jsonl'),
    ledger.map((r, i) => JSON.stringify({ ...r, atMs: 1000 + i })).join('\n') + '\n')
  const calls = []
  const read = legacyHistory({
    paths, agentId, authorize: () => true,
    svcRequest: async (viewer, req) => {
      assert.equal(viewer, agentId)
      assert.equal(req.method, 'GET')
      calls.push(req.path)
      if (req.path.endsWith('/timeline')) return { ok: true, body: { items: timeline, nextCursor: null } }
      if (req.path.endsWith('/submissions')) return { ok: true, body: { items: [], next_cursor: null } }
      return { ok: true, body: { visibility: 'full', detail: { instance } } }
    },
  })
  const result = await read({ workflowInstanceId })
  assert.equal(calls.length, 3)
  const [links] = result.assistance
  for (const [key, kind] of Object.entries({ request: 'svc_ASSISTANCE_REQUESTED',
    escalation: 'svc_ASSISTANCE_ESCALATED_TO_HUMAN', resolution: 'svc_ASSISTANCE_RESOLVED',
    resumePlan: 'attempt_attempt_planned', executionEscalation: 'attempt_escalation_requested' })) {
    assert.equal(result.observations[links[key]].kind, kind)
  }
  assert.equal(result.coverage.complete, false)
})
