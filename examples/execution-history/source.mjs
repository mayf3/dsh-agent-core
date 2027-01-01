// A narrow consistency check on already authorized structured EH results.
// No query, service call, complete-history inference, or access to journals.
import { computeReportId, encodeCursor, sourceReadRevision as digest, stableStringify } from '../../packages/execution-history/src/boundary.js'
import { timelineToRecords } from '../../packages/execution-history/src/loaders/svc-facts.js'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const same = (a, b) => stableStringify(a) === stableStringify(b)
const required = ['svc_detail', 'svc_timeline', 'svc_submissions']

function requireFact(ok) {
  if (!ok) throw new Error('unverified source')
}

function pageOf(reply) {
  if (!Object.hasOwn(reply, 'ok')) return reply
  requireFact(reply.ok === true)
  return reply.result
}

function cut(page, viewer, workflowInstanceId) {
  const { queryRoot, readBoundary, reportId, totalRecords, gaps } = page
  requireFact(same(page.viewer, viewer) && queryRoot.root === 'workflow_instance'
    && queryRoot.workflowInstanceId === workflowInstanceId && Number.isSafeInteger(totalRecords) && totalRecords > 0)
  const { root, cursor, limit, view, audience, ...args } = queryRoot
  const { sourceGenerationToken, sources } = readBoundary
  requireFact(reportId === computeReportId(root, args, sourceGenerationToken))
  requireFact(Array.isArray(gaps) && gaps.every(gap => gap.code === 'CORRELATION_GAP'
    && gap.stage === 'dispatch_attempts' && gap.knownFacts?.workflowInstanceId === workflowInstanceId))
  requireFact(Array.isArray(sources) && new Set(sources.map(s => s.name)).size === sources.length)
  for (const name of required) {
    const meta = sources.find(s => s.name === name)
    requireFact(meta?.status === 'OK' && !meta.skippedLines && !meta.truncated
      && /^[a-f0-9]{64}$/.test(sourceGenerationToken[name]?.revision))
  }
  // Wall time and observation times can legitimately differ across reads.
  const result = page.summary.workflowResult
  requireFact(result.workflowInstanceId === workflowInstanceId)
  return { reportId, sourceGenerationToken, sources, totalRecords, gaps, args, outcome: result.businessOutcome }
}

function validViewer(value) {
  return typeof value === 'string' && /^agt_[A-Za-z0-9_-]+$/.test(value)
}

function serviceRows(pages, agentId, workflowInstanceId) {
  requireFact(Array.isArray(pages) && pages.length && uuid.test(workflowInstanceId) && validViewer(agentId))
  const viewer = { agentId, scope: 'self' }
  const first = pageOf(pages[0])
  const origin = cut(first, viewer, workflowInstanceId)
  const rows = []
  for (const [i, reply] of pages.entries()) {
    const page = pageOf(reply)
    requireFact(same(cut(page, viewer, workflowInstanceId), origin)
      && Array.isArray(page.timeline) && page.timeline.length)
    for (const row of page.timeline) {
      requireFact(row.order === rows.length + 1 && row.orderAuthority === 'NON_AUTHORITY_PAGINATION_ONLY')
      rows.push(row)
    }
    requireFact(page.nextCursor === (i + 1 < pages.length ? encodeCursor(rows.length) : undefined))
  }
  requireFact(rows.length === first.totalRecords)
  const bySource = {}
  for (const name of required) {
    const entries = rows.filter(row => row.source === name)
    const token = origin.sourceGenerationToken[name]
    requireFact(entries.length === token.rows && entries.length > 0 && entries.every(row =>
      row.provenanceClass === 'PRIMARY_PERSISTED' && row.nativeRefs.workflowInstanceId === workflowInstanceId))
    if (name !== 'svc_timeline') {
      requireFact(entries.length === 1 && entries[0].kind === (name === 'svc_detail' ? 'svc_instance' : name))
      requireFact(token.revision === digest({ status: { status: 'OK' }, data: [entries[0].data] }))
    }
    bySource[name] = entries
  }
  return { bySource, dispatchMissing: origin.gaps.length > 0, outcome: origin.outcome }
}

function checkEvents(entries, history, workflowInstanceId) {
  // Use native sequence, never interleaved wall-clock order, for event joins.
  const ordered = [...entries].sort((a, b) => a.nativeSeq - b.nativeSeq)
  const events = ordered.map(row => row.data)
  const refs = timelineToRecords(events)
  const submissions = new Map(history.map(row => [row.submission_id, row]))
  requireFact(submissions.size === history.length && events.length === history.length + 1)
  const seen = new Set()
  for (const [i, event] of events.entries()) {
    const row = ordered[i]
    requireFact(row.kind === refs[i].kind && same(row.nativeRefs, refs[i].nativeRefs)
      && row.nativeSeq === i + 1 && event.event_sequence === i + 1
      && event.workflow_instance_id === workflowInstanceId && uuid.test(event.event_id)
      && !seen.has(event.event_id) && uuid.test(event.command_id)
      && event.old_workflow_state_version === i && event.new_workflow_state_version === i + 1
      && uuid.test(event.target_node_visit_id) && event.event_data_digest === digest(event.event_data))
    seen.add(event.event_id)
    if (!i) {
      requireFact(event.event_type === 'INSTANCE_CREATED' && event.submission_id == null)
      continue
    }
    const item = submissions.get(event.submission_id)
    const data = event.event_data
    requireFact(['WORKFLOW_TRANSITION_COMMITTED', 'WORKFLOW_CONTEXT_REVISED_AND_TRANSITION_COMMITTED'].includes(event.event_type)
      && uuid.test(event.submission_id) && item?.workflow_instance_id === workflowInstanceId
      && item.source_node_visit_id === events[i - 1].target_node_visit_id && item.source_node_visit_id === event.source_node_visit_id
      && uuid.test(item.author_principal_id) && item.author_principal_id === event.actor_principal_id
      && uuid.test(item.transition_id) && item.transition_id === event.event_data.transition_definition_id
      && uuid.test(item.context_revision_id) && item.context_revision_id === event.context_revision_id
      && item.transition_effect === event.transition_effect && event.transition_effect === data.transition_effect
      && event.source_node_visit_id === data.source_node_visit_id && event.target_node_visit_id === data.target_node_visit_id
      && event.context_revision_id === data.context_revision_id
      && ['ADVANCE', 'RETURN', 'TERMINATE'].includes(event.transition_effect)
      && item.payload_digest === event.event_data.submission_payload_digest && item.payload_digest === digest(item.payload))
    submissions.delete(event.submission_id)
  }
  return events.at(-1)
}

export function readSlice({ pages, agentId, workflowInstanceId }) {
  const { bySource, dispatchMissing, outcome } = serviceRows(pages, agentId, workflowInstanceId)
  const detail = bySource.svc_detail[0].data
  const { instance, current_node_visit_id } = detail.detail
  const history = bySource.svc_submissions[0].data
  requireFact(detail.visibility === 'full' && instance.workflow_instance_id === workflowInstanceId
    && instance.is_terminal === true && instance.cancelled === false
    && history.next_cursor === null && !Object.hasOwn(history, 'nextCursor')
    && Array.isArray(history.items) && history.items.length > 0)
  const last = checkEvents(bySource.svc_timeline, history.items, workflowInstanceId)
  requireFact(last.new_workflow_state_version === instance.workflow_state_version
    && last.target_node_visit_id === current_node_visit_id && last.transition_effect !== 'RETURN')
  // Reject a conflicting read projection. This does not assess acceptance.
  requireFact(outcome.workflowStateVersion === instance.workflow_state_version
    && outcome.state === (last.transition_effect === 'TERMINATE' ? 'TERMINATED' : 'FORWARD')
    && outcome.evidence.workflowInstanceId === workflowInstanceId && outcome.evidence.eventId === last.event_id
    && outcome.evidence.submissionId === last.submission_id && outcome.evidence.commandId === last.command_id)
  return { payloads: history.items.map(row => row.payload), dispatchMissing }
}
