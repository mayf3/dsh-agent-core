import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { sourceReadRevision as hash } from '../../packages/execution-history/src/boundary.js'
import { assembleResult } from '../../packages/execution-history/src/report.js'
import { timelineToRecords } from '../../packages/execution-history/src/loaders/svc-facts.js'
import { diagnose, evidenceDigest } from './diagnose.mjs'

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const workflowInstanceId = id(1)
const newViewer = () => `agt_${randomUUID()}`
const fixed = { input: hash(1), demand: hash(2), material: hash(3), gate: hash(4) }

// Synthetic JSON only. Exercise the real EH page assembler, not a run or replay.
function sample({ stop = true, mutate = () => {} } = {}) {
  const agentId = newViewer()
  const items = []
  const events = [null, { requirementSha256: fixed.demand }, { artifactSha256: fixed.material }].map((payload, n) => {
    const event = {
      event_id: id(10 + n), command_id: id(20 + n), workflow_instance_id: workflowInstanceId,
      event_type: n ? 'WORKFLOW_TRANSITION_COMMITTED' : 'INSTANCE_CREATED',
      actor_principal_id: id(30 + n), context_revision_id: id(40 + n),
      source_node_visit_id: n ? id(49 + n) : null, target_node_visit_id: id(50 + n),
      old_workflow_state_version: n, new_workflow_state_version: n + 1, event_sequence: n + 1,
      submission_id: n ? id(60 + n) : null, transition_effect: n === 2 && stop ? 'TERMINATE' : 'ADVANCE',
      created_at: new Date(1000 * n + 1000).toISOString(),
    }
    if (n) {
      items.push({
        submission_id: event.submission_id, workflow_instance_id: workflowInstanceId,
        context_revision_id: event.context_revision_id, author_principal_id: event.actor_principal_id,
        source_node_visit_id: event.source_node_visit_id, transition_id: id(70 + n),
        transition_effect: event.transition_effect, payload, payload_digest: hash(payload),
      })
    }
    const data = { submission_payload_digest: hash(payload), transition_definition_id: id(70 + n),
      transition_effect: event.transition_effect, context_revision_id: event.context_revision_id,
      source_node_visit_id: event.source_node_visit_id, target_node_visit_id: event.target_node_visit_id }
    return { ...event, event_data: data, event_data_digest: hash(data) }
  })
  const detail = { visibility: 'full', detail: { instance: {
    workflow_instance_id: workflowInstanceId, workflow_state_version: 3, is_terminal: true, cancelled: false,
  }, current_node_visit_id: id(52) } }
  const history = { items, next_cursor: null }
  mutate({ events, detail, history })
  const records = timelineToRecords(events)
  const loadedSources = new Map([['svc_timeline', {
    status: { status: 'OK' }, rows: events.length, revision: hash(events),
  }]])
  for (const [source, kind, data] of [['svc_detail', 'svc_instance', detail], ['svc_submissions', 'svc_submissions', history]]) {
    const status = { status: 'OK' }
    loadedSources.set(source, { status, rows: 1, revision: hash({ status, data: [data] }) })
    records.push({ source, kind, data, atMs: null, nativeRefs: { workflowInstanceId }, provenanceClass: 'PRIMARY_PERSISTED' })
  }
  const businessOutcome = { workflowStateVersion: 3, state: stop ? 'TERMINATED' : 'FORWARD',
    evidence: { workflowInstanceId, eventId: id(12), submissionId: id(62), commandId: id(22) } }
  const build = { records, correlations: [], observations: [], workflowResult: { workflowInstanceId, businessOutcome },
    gaps: [{ code: 'CORRELATION_GAP', stage: 'dispatch_attempts', knownFacts: { workflowInstanceId } }] }
  const pages = []
  let cursor
  do {
    const page = assembleResult({ root: 'workflow_instance', args: { workflowInstanceId }, build,
      loadedSources, viewer: { agentId, audit: false }, nowMs: 1000 + pages.length, cursor, limit: 2, brief: () => 'private' })
    pages.push(structuredClone(page))
    cursor = page.nextCursor
  } while (cursor)
  const trials = [false, true, false, true].map(pass => ({
    model: { kind: 'fixed', called: false }, task: { ...fixed, attempts: 2 },
    environment: { runtime: 'local', depth: pass ? 2 : 1 },
    outcome: pass ? 'PASS' : 'REJECT', effect: 'READ_ONLY', checks: { preserved: true, noWrite: true },
    trace: [['open', 'ok'], ['inspect', pass ? 'found' : 'denied'], ['exit', pass ? 0 : 1]],
    observation: { write: false, network: false, subprocess: false, exitCode: pass ? 0 : 1 },
  }))
  return { pages, workflowInstanceId, agentId, trials, layer: 'WORKBENCH_OPERATION' }
}

const review = input => ({
  author: id(3), reviewer: id(4), verdict: 'PASS', checks: { compared: true }, evidenceSha256: evidenceDigest(input),
})

function held(input, proof = review(input), reason) {
  const out = diagnose(input, proof)
  assert.equal(out.status, 'HOLD')
  if (reason) assert.equal(out.reason, reason)
  assert.equal(out.next, 'HOLD')
  assert.equal(out.changeAllowed, false)
  assert.equal(out.fullTrace, false)
  assert.equal(out.externalWrite, false)
  assert.equal(out.modelQuality, null)
  assert.equal(out.promotion, 'DISABLED')
  assert.ok(!Object.hasOwn(out, 'field'))
}

test('local contrast on both page forms keeps gaps and never recommends execution', () => {
  for (const stop of [false, true]) {
    const input = sample({ stop })
    if (stop) input.pages = input.pages.map(result => ({ ok: true, result }))
    const before = structuredClone(input)
    const proof = review(input)
    const out = diagnose(input, proof)
    assert.deepEqual(out, {
      sourceStatus: 'SERVICE_SLICE', fullTrace: false, modelQuality: null, externalWrite: false,
      changeAllowed: false, promotion: 'DISABLED', gaps: ['LEGACY_UNSEALED', 'DISPATCH_UNOBSERVED'],
      status: 'CONTROLLED_COMPARISON', axis: 'environment', field: 'environment.depth', firstDifference: 'inspect',
      operationIndex: 1, sequence: ['REJECT', 'PASS', 'REJECT', 'PASS'], evidence: proof.evidenceSha256,
      next: 'REVIEW_ONLY', claim: 'LOCAL_CONTRAST_ONLY',
    })
    assert.deepEqual(input, before)
  }
})

test('an intact source alone cannot substitute for trials or an independent same-input review', () => {
  const input = sample()
  assert.equal(diagnose(input).sourceStatus, 'SERVICE_SLICE')
  held(input, null, 'NO_INDEPENDENT_REVIEW')
  for (const change of [{ author: id(4) }, { checks: {} }, { checks: { ok: 1 } }, { verdict: 'UNKNOWN' }]) {
    held(input, { ...review(input), ...change }, 'NO_INDEPENDENT_REVIEW')
  }
  const stale = review(input)
  input.pages[0].timeline[0].brief = 'changed'
  held(input, stale, 'NO_INDEPENDENT_REVIEW')
  const previous = review(input)
  input.trials[1].environment.depth++
  held(input, previous, 'NO_INDEPENDENT_REVIEW')
  delete input.trials
  held(input, null, 'INCOMPLETE_CROSSOVER')
})

test('loss, mixed roots, page corruption or wrong scope stay unverified even with a fresh review', () => {
  for (const change of [
    x => { delete x.pages }, x => x.pages.pop(), x => x.pages.shift(),
    x => x.pages.splice(1, 1), x => x.pages.reverse(), x => x.pages.push(x.pages[0]),
    x => { x.pages[1] = { ok: false } }, x => { x.agentId = newViewer() },
    x => { x.workflowInstanceId = id(200) }, x => { x.pages[1].viewer.scope = 'audit' },
    x => { x.pages[1].queryRoot.workflowInstanceId = id(900) },
    x => { x.pages[1].readBoundary.sourceGenerationToken.svc_timeline.rows++ },
    x => { x.pages[0].timeline[0].provenanceClass = 'RECOVERY_SYNTHETIC' },
    x => { x.pages[1].timeline[0].nativeRefs.submissionId = id(100) },
    x => { x.pages[1].timeline[0].data.event_data.transition_effect = 'RETURN' },
    x => { x.pages[1].timeline[0].order++ }, x => { x.pages[0].nextCursor = 'other' },
    x => { for (const p of x.pages) p.summary.workflowResult.businessOutcome.state = 'UNKNOWN' },
    x => { for (const p of x.pages) p.gaps.push({ code: 'TRUNCATED' }) },
    x => { for (const p of x.pages) p.readBoundary.sources[0].status = 'ABSENT' },
  ]) {
    const input = sample()
    change(input)
    held(input, review(input), 'UNVERIFIED_TRACE')
  }
})

test('matching malformed viewer identities fail the type and format checks', () => {
  for (const value of [[newViewer()], randomUUID(), newViewer() + '/']) {
    const input = sample()
    input.agentId = value
    for (const page of input.pages) page.viewer.agentId = value
    held(input, review(input), 'UNVERIFIED_TRACE')
  }
})

test('terminal projection cannot cover a broken event, material or visit chain', () => {
  for (const mutate of [
    x => x.history.items.pop(), x => { x.history.next_cursor = 'more' },
    x => { x.history.items[0].payload.requirementSha256 = hash(23) },
    x => { x.history.items[1].author_principal_id = id(201) },
    x => { x.events[1].event_id = id(10) }, x => { x.events[1].source_node_visit_id = id(100) },
    x => { x.detail.detail.instance.is_terminal = false }, x => { x.detail.detail.instance.cancelled = true },
  ]) {
    const input = sample({ mutate })
    held(input, review(input), 'UNVERIFIED_TRACE')
  }
})

test('require four read-only trials with the same material, settings, checks and comparable observations', () => {
  for (const change of [
    x => { x.layer = 'OTHER' }, x => x.trials.pop(),
    x => { x.trials[2].effect = 'UNKNOWN' }, x => { x.trials[2].observation.write = true },
    x => { x.trials[0].checks.preserved = false }, x => { x.trials[3].checks = {} },
    x => { x.trials[1].outcome = 'UNCERTAIN' }, x => { x.trials[0].outcome = 'PASS' },
    x => { x.trials[2].task.attempts++ }, x => { x.trials[3].trace[1][1] = 'other' },
    x => { x.trials[0].trace.length = 0 }, x => { x.trials[0].trace[1][1] = 'UNKNOWN' },
    x => { for (const t of x.trials) t.task.material = hash(20) },
    x => { for (const t of x.trials) t.task.demand = hash(21) },
    x => { for (const t of x.trials) t.environment.depth = 1 },
    x => { for (const t of x.trials) t.trace = [['open', 'same']] },
    x => { for (const t of x.trials) if (t.outcome === 'PASS') t.task.attempts++ },
    x => { for (const t of x.trials) if (t.outcome === 'PASS') t.trace[0][0] = 'different' },
    x => { for (const t of x.trials) t.environment.depth = [1, 2] },
    x => { for (const t of x.trials) t.environment['a.b'] = 1 },
  ]) {
    const input = sample()
    change(input)
    held(input)
  }
})

test('model setting names or called flags do not demonstrate actual calls', () => {
  const input = sample()
  for (const t of input.trials) {
    t.model.revision = t.environment.depth
    delete t.environment.depth
  }
  held(input, review(input), 'MODEL_NOT_OBSERVED')
  for (const t of input.trials) t.model.called = true
  held(input, review(input), 'MODEL_NOT_OBSERVED')
  for (const [i, t] of input.trials.entries()) {
    t.observation.modelCalls = 1
    t.observation.modelEvidenceSha256 = hash({ ordinal: i })
  }
  held(input, review(input), 'MODEL_NOT_OBSERVED')
  const reviewed = () => ({ ...review(input), checks: { modelEvidence: true } })
  const out = diagnose(input, reviewed())
  assert.equal(out.field, 'model.revision')
  assert.equal(out.modelQuality, null)
  assert.equal(out.changeAllowed, false)
  input.trials[3].observation.modelEvidenceSha256 = input.trials[1].observation.modelEvidenceSha256
  held(input, reviewed(), 'MODEL_NOT_OBSERVED')
})
