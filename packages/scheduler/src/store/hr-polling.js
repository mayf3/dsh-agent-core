import { workflowTimerEscalationEnabled } from '../../../workflow-execution/src/recovery/timer-escalation.js'

// CTR-WTE-005/008. Stable dispatcher identities in the scheduler inventory
// (business-recon-20261108-evidence.json). A display name or a prompt is
// never an identity. Preserve the original ids for pre-logicalKey restores.
const dispatchers = new Map([
  ['agt_hr-agent:hr-workflow-auto-dispatch', 'b115cb96-8a4f-49be-9baa-519223022b59'],
  ['agt_hr-agent:hr-workflow-dispatcher-v5', '0a008790-1cb2-4911-af8c-92c58df75f2c'],
  ['agt_hr-agent:hr-workflow-dispatcher-v6', 'f136b336-1e02-4d7f-ad52-b8c78e7b9305'],
  ['agt_hr-agent:hr-workflow-dispatcher-v7', '064ea914-5d6e-4a13-93be-13cafa952768'],
])
const dispatcherIds = new Set(dispatchers.values())

export function isLegacyHrPollingJob(job) {
  if (!job || (job.schedule?.kind ?? job.scheduleKind) === 'at') return false
  const id = job.id ?? job.jobId
  if (dispatchers.has(job.logicalKey) || dispatcherIds.has(id)) return true
  // Installation-specific pollers can be retired by exact job id as well.
  const configured = process.env.WORKFLOW_HR_POLLING_JOB_IDS
  return Boolean(id && configured && configured.split(',').some(value => value.trim() === id))
}

function rejectPolling() {
  throw Object.assign(new Error('event-driven HR escalation disables legacy HR polling'), {
    code: 'HR_POLLING_DISABLED',
  })
}

export function assertHrPollingAllowed(job, options) {
  if (workflowTimerEscalationEnabled(options) && isLegacyHrPollingJob(job)) rejectPolling()
}

// Compatibility persist/import paths share this mutation boundary. Existing
// rows can still be disabled, removed, or have their ledger projections
// refreshed. Neither a new definition nor a disabled-to-enabled flip can pass.
export function guardHrPollingMutation(jobs) {
  const prior = new Map(jobs.filter(isLegacyHrPollingJob).map(job => [job.id, job.enabled]))
  return nextJobs => {
    for (const job of nextJobs) {
      const wasPoller = prior.has(job.id)
      // A retained id cannot gain or shed its polling identity. Otherwise a
      // compatibility writer could re-key a masked row and restore it.
      if (wasPoller !== isLegacyHrPollingJob(job)) rejectPolling()
      if (wasPoller && !prior.get(job.id) && job.enabled) rejectPolling()
    }
  }
}

// Mask only the engine's view, including post-mutation refreshes. Keep the
// durable definitions, occurrences and fences available for reconciliation
// and config-only rollback. Neither startup catch-up nor retry sees a due job.
export function suppressHrPolling(doc) {
  const jobs = doc.jobs.map(job => job.enabled && isLegacyHrPollingJob(job)
    ? { ...job, enabled: false, state: { ...job.state, nextRunAtMs: undefined } }
    : job)
  return { ...doc, jobs }
}
