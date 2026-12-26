/** Offline restricted round over synthetic Svc response shapes and the real durable store. */
import {
  BASIS, OTHER_OWNER, OTHER_VISIT_ID, REQUEST_ID,
  escalatePayload, humanReadback, makeAcceptanceStore, makeDetail, makeIo,
  runRound, scriptedNext, writeSuggestion,
} from './owner-followup-round.js'

export async function scenario(t, {
  change = () => {}, detail = {}, after = {}, reply, inbox, proposal = escalatePayload(),
} = {}) {
  const { store } = await makeAcceptanceStore(t)
  // The real Svc detail has no decisionRevision. The current routing owns it.
  const owner = makeDetail(detail)
  delete owner.decisionRevision
  const current = (await makeIo({ personal: true }).io.readDecisionRouting()).result
  delete current.workflowStateVersion
  delete current.recipientDesignation
  let reads = 0
  let submitted = false
  const { io, calls } = makeIo({
    onDetail: () => ({ ok: true, result: submitted && !reply ? humanReadback(after) : owner }),
    onInbox: () => ({ ok: true, result: { items: inbox ?? [owner] } }),
    onRouting: () => {
      const result = structuredClone(current)
      if (++reads > 1) change(result)
      return { ok: true, result }
    },
    onWrite: {
      escalate_to_human: () => {
        submitted = true
        return reply ?? { ok: true, result: humanReadback() }
      },
    },
  })
  const suggestion = writeSuggestion('escalate_to_human', proposal, { ...BASIS, decisionRevision: null })
  const next = scriptedNext([{kind: 'read', operation: 'decision_routing'}, suggestion, {kind: 'stop'}]).next
  const outcome = await runRound({ store, io, next, enforceDisposition: true })
  const {record} = await store.readRecord(REQUEST_ID)
  return { calls, outcome, record, submitted, reads }
}

// Separate executable observer for the pinned Lean verifier. Record what the
// runner actually did and what the durable store retained, never a prediction.
async function observe(input) {
  const cleanup = []
  try {
    const { calls, outcome, record } = await scenario({ after: f => cleanup.push(f) }, input)
    const posts = calls.filter(item => item.op === 'escalate_to_human').length
    if (posts > 1 || (posts === 0) !== (record.state === 'ACCEPTED')) throw new Error('intent mismatch')
    if (outcome.humanRequested !== (record.state === 'COMPLETED')) throw new Error('readback mismatch')
    const stages = [posts === 1, outcome.humanRequested, record.state === 'UNKNOWN',
      outcome.unclosed === false && outcome.handoff?.nextAction === 'RECONCILE']
    return stages.map(x => x ? '1' : '0').join('')
  } finally {
    for (const dispose of cleanup) dispose()
  }
}

if (import.meta.main) {
  const rows = {
    valid: {},
    changedRevision: { change: r => r.decisionRevision++ },
    changedDigest: { change: r => { r.questionDraftDigest = '0'.repeat(64) } },
    changedVisit: { change: r => { r.nodeVisitId = OTHER_VISIT_ID } },
    emptyEvidence: { change: r => { r.evidenceRefs = [] } },
    missingBlocker: { detail: { missingEvidence: ['blocker'] } },
    recipient: { change: r => { r.disposition.responsiblePrincipalId = OTHER_OWNER } },
    withdrawn: { change: r => { r.recipientDesignationActive = false } },
    timer: { detail: { ownerFollowup: { deadlineAt: '2026-12-17T00:00:00Z' } } },
    technical: { change: r => { r.classification = 'TECHNICAL' } },
    gap: { detail: { ownerFollowupGap: {kind: 'SOURCE_UNVERIFIED', nextAction: 'RECONCILE'} } },
    refused: { reply: {ok:false, error:{status:422, code:'decision_routing_guard_failed'}} },
    ack: { reply: {ok:true, result:{accepted:true}} },
    wrongRead: { after: { escalatedByPrincipalId:OTHER_OWNER } },
  }
  const actual = {}
  for (const [name, input] of Object.entries(rows)) actual[name] = await observe(input)
  console.log(JSON.stringify(actual))
}
