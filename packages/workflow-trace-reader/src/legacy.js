import { queryExecutionTrace } from '../../execution-history/src/index.js'
import { check, fields, uuid, string, TraceError } from '../../workflow-trace-source/src/wire.js'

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
      if (page.gaps?.length || page.readBoundary?.sources?.some(row => row.status !== 'OK' || row.skippedLines)) {
        gaps.add('SOURCE_UNAVAILABLE')
      }
      for (const entry of page.timeline) {
        check(entry.atMs === null || Number.isSafeInteger(entry.atMs))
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
      coverage: { mode: 'BEST_EFFORT', denominatorKnown: false, complete: false,
        verifiedThroughCut: false, gaps: [...gaps], businessOutcome: 'UNKNOWN' },
    }
  }
}
