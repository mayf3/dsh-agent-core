import { queryExecutionTrace } from '../index.js'
import { DEFAULT_CAPS } from '../correlate/context.js'
import { assistanceProjection } from '../workflow-trace-validation/assistance.js'
import { check, fields, uuid, string, TraceError } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

const TIMELINE_LIMIT = 2000
const SUBMISSION_LIMIT = 50

// Svc returns a TimeUuidCursor anchored at the page's last visible item.
function hasContinuation(page) {
  const names = ['next_cursor','nextCursor'].filter(k => Object.hasOwn(page,k))
  check(names.length === 1 && page.items.length <= SUBMISSION_LIMIT)
  const next = page[names[0]]
  if (next === null) return false
  const last = page.items.at(-1)
  const snake = names[0] === 'next_cursor'
  const time = snake ? 'created_at' : 'createdAt'
  const stamp = string(next[time])
  check(page.items.length === SUBMISSION_LIMIT && uuid(next.id) === last[snake ? 'submission_id' : 'submissionId'] &&
    stamp === last[time] && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(stamp) &&
    Number.isFinite(Date.parse(stamp)) && new Date(stamp).toISOString().slice(0,19) === stamp.slice(0,19))
  return true
}

// The old loader asks for a single 50-item submissions page and at most
// 2,000 timeline events. These are alert thresholds, never stop conditions.
// Use only the self projection. Do not enumerate hidden journals or request
// more pages from a service on behalf of the caller.
function projectionBounds(gaps) {
  let sessions = 0
  let events = 0
  let submissions = 0
  function observe(entry) {
    if (entry.source === 'session_journal' && entry.kind === 'session_view') sessions++
    if (entry.source === 'svc_timeline') events++
    if (entry.source !== 'svc_submissions' || entry.kind !== 'svc_submissions') return
    const page = entry.data
    if (!Array.isArray(page?.items)) {
      gaps.add('SOURCE_UNAVAILABLE')
      return
    }
    submissions += page.items.length
    // A positive continuation is evidence of an unread page. Missing or
    // invalid cursor metadata cannot prove either the end or another page.
    try {
      if (hasContinuation(page)) gaps.add('TRUNCATED')
    } catch { gaps.add('SOURCE_UNAVAILABLE') }
  }
  function reached() {
    const limits = []
    if (sessions >= DEFAULT_CAPS.maxSessionsPerQuery) limits.push('SESSION_VIEWS')
    if (submissions >= SUBMISSION_LIMIT) limits.push('SUBMISSIONS')
    if (events >= TIMELINE_LIMIT) limits.push('TIMELINE_EVENTS')
    return limits
  }
  return {observe,reached}
}

/**
 * Collect only a same-viewer legacy projection for the guarded reader. The installed
 * visibility check is independent of EH, whose local audit path is never used here.
 * No filesystem path, raw message, gap detail or content hash leaves this adapter.
 */
export function legacyHistory({ agentId, paths, svcRequest, authorize, query = queryExecutionTrace }) {
  check(typeof svcRequest === 'function' && typeof authorize === 'function')
  check(/^agt_[A-Za-z0-9_-]+$/.test(string(agentId)))
  return async input => {
    fields(input, 'workflowInstanceId')
    const id = uuid(input.workflowInstanceId)
    let cursor
    let reportId
    let expected
    const seen = new Set()
    const observations = []
    const gaps = new Set(['LEGACY_UNSEALED'])
    const bounds = projectionBounds(gaps)
    const assistance = assistanceProjection(id)
    const allowed = async () => check(await authorize({ agentId, workflowInstanceId: id }) === true, 'NOT_FOUND_OR_DENIED')
    do {
      await allowed()
      const reply = await query({
        root: 'workflow_instance', args: { workflowInstanceId: id }, viewer: { agentId, audit: false },
        paths, svcRequest, view: 'structured', limit: 200, cursor,
      })
      if (reply?.ok !== true) throw new TraceError('NOT_FOUND_OR_DENIED')
      const page = reply.result
      check(page.viewer?.agentId === agentId && page.viewer.scope === 'self'
        && page.queryRoot?.root === 'workflow_instance' && page.queryRoot.workflowInstanceId === id)
      reportId ??= string(page.reportId)
      expected ??= page.totalRecords
      check(reportId === page.reportId && Number.isSafeInteger(expected) && page.totalRecords === expected, 'CUT_UNSTABLE')
      if (page.summary?.fiveDimensions?.evidenceIntegrity?.verdict === 'PARTIAL' ||
        page.gaps?.length || page.readBoundary?.sources?.some(row => row.status !== 'OK' || row.skippedLines)) {
        gaps.add('SOURCE_UNAVAILABLE')
      }
      if (page.gaps?.some(gap => gap?.code === 'TRUNCATED')) gaps.add('TRUNCATED')
      for (const entry of page.timeline) {
        check(entry.atMs === null || Number.isSafeInteger(entry.atMs))
        bounds.observe(entry)
        assistance.observe(entry, observations.length)
        observations.push({ atMs: entry.atMs, source: string(entry.source), kind: string(entry.kind) })
      }
      cursor = page.nextCursor
      if (cursor !== undefined) {
        check(string(cursor) && !seen.has(cursor) && page.timeline.length && observations.length < expected, 'INTERRUPTED')
        seen.add(cursor)
      }
    } while (cursor !== undefined)
    check(observations.length === expected, 'INTERRUPTED')
    await allowed()
    return {
      observations,
      ...assistance.finish(gaps),
      coverage: { mode: 'BEST_EFFORT', denominatorKnown: false, complete: false,
        verifiedThroughCut: false, gaps: [...gaps], limitsReached: bounds.reached(), businessOutcome: 'UNKNOWN' },
    }
  }
}
