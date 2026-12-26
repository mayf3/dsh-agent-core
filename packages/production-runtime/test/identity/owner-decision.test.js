import test from 'node:test'
import assert from 'node:assert/strict'
import { CASE_ID, OTHER_CASE_ID, OTHER_OWNER, OTHER_VISIT_ID, PACKET, escalatePayload, makeDetail } from '../fixtures/owner-followup-round.js'
import { scenario } from '../fixtures/owner-decision.js'

test('CTR-OF-006/007: only fresh same-visit routing may cause a human request', async t => {
  const result = await scenario(t)
  assert.equal(result.reads, 2)
  assert.equal(result.record.state, 'COMPLETED')
  assert.equal(result.outcome.humanRequested, true)
  assert.equal(result.calls.filter(x => x.op === 'escalate_to_human').length, 1)
  assert.equal(result.calls.at(-1).op, 'readDetail')
})

for (const [reason, input] of Object.entries({
  'changed revision': { change: r => r.decisionRevision++ },
  'changed draft': { change: r => { r.questionDraftDigest = 'f'.repeat(64) } },
  'wrong visit': { change: r => { r.nodeVisitId = OTHER_VISIT_ID } },
  'missing case': { change: r => { delete r.assistanceCaseId } },
  'absent references': { change: r => { delete r.evidenceRefs } },
  'empty references': { change: r => { r.evidenceRefs = [] } },
  'repeated references': { change: r => r.evidenceRefs.push(r.evidenceRefs[0]) },
  'revoked recipient': { change: r => { r.recipientDesignationActive = false } },
  'wrong recipient': { change: r => { r.disposition.responsiblePrincipalId = OTHER_OWNER } },
  'unverified evidence': { detail: { missingEvidence: ['verified_blocker'] } },
  'unbound message': { proposal: escalatePayload({ escalation: { message: 'Please help' } }) },
  'unsupported emergency': { proposal: escalatePayload({ escalation: { message: 'Stop', supportingPayload: { urgent: true } } }) },
})) {
  test('CTR-OF-007: zero new intents on ' + reason, async t => {
    const { submitted, record, outcome } = await scenario(t, input)
    assert.equal(submitted, false)
    assert.equal(record.state, 'ACCEPTED')
    assert.equal(outcome.ok, false)
    assert.equal(outcome.unclosed, true)
  })
}

const gap = { kind: 'SOURCE_UNVERIFIED', nextAction: 'RECONCILE' }
test('CTR-OF-007: a real service gap must refer to the same Owner inbox obligation', async t => {
  const detail = {ownerFollowupGap: gap, knownPriorOperationRef: 'operation-1'}
  const {outcome, submitted} = await scenario(t, { detail })
  assert.equal(submitted, false)
  assert.equal(outcome.unclosed, false)
  assert.equal(outcome.handoff.assistanceCaseId, CASE_ID)
  assert.equal(outcome.handoff.ownerPrincipalId, PACKET.ownerPrincipalId)
  assert.equal(outcome.handoff.knownPriorOperationRef, 'operation-1')
  assert.equal(outcome.handoff.nextAction, 'RECONCILE')
  assert.equal(outcome.handoff.closed, false)
  for (const inbox of [[], [makeDetail({ ...detail, assistanceCaseId: OTHER_CASE_ID })],
    [makeDetail({ ...detail, ownerFollowup: { ownerPrincipalId: OTHER_OWNER } })]]) {
    const bad = await scenario(t, {detail, inbox})
    assert.equal(bad.outcome.unclosed, true)
  }
})

test('CTR-OF-003: guard refusal is not an answer and retains a same-Owner check', async t => {
  const { outcome, calls, record } = await scenario(t, {
    reply: { ok: false, error: { status: 422, code: 'decision_routing_guard_failed' } },
  })
  assert.equal(record.state, 'FAILED')
  assert.equal(outcome.errorCode, 'decision_routing_guard_failed')
  assert.equal(outcome.humanRequested, false)
  assert.equal(outcome.handoff.ownerPrincipalId, PACKET.ownerPrincipalId)
  assert.equal(outcome.unclosed, true) // there is no authoritative gap nextAction
  assert.equal(calls.at(-1).op, 'readOwnerInbox')
})

for (const [name, input] of Object.entries({
  ack: { reply: {ok: true, result:{accepted:true}} },
  transport: { reply: {ok:false, error:{code:'transport_failure'}} },
  'revoked access': { after: { ownerGrant:false } },
  'requester only': { after: { currentAccess:'requester' } },
  'owner changed': { after: { ownerFollowup: { ownerPrincipalId:OTHER_OWNER } } },
  'mismatched revision': { after: { decisionRevision:3 } },
  'wrong status': { after: { status:'OWNER_PENDING', humanGate: {state:'HUMAN_REQUIRED'} } },
  'wrong case': { after: { assistanceCaseId:OTHER_CASE_ID } },
  'wrong owner': { after: { escalatedByPrincipalId:OTHER_OWNER } },
  'wrong revision': { after: { escalation:{supportingPayload:{decisionRouting:{decisionRevision: 1}}} } },
})) {
  test('CTR-OF-003: retain unknown and do not resubmit after ' + name, async t => {
    const { record, outcome, calls } = await scenario(t, input)
    assert.equal(record.state, 'UNKNOWN')
    assert.equal(outcome.humanRequested, false)
    assert.equal(calls.filter(x => x.op === 'escalate_to_human').length, 1)
    assert.equal(outcome.pendingWrite.operation, 'escalate_to_human')
  })
}
