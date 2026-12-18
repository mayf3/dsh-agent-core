import { Scheduler as SchedulerEngine } from '../scheduler.js'
import { createJobOp, updateJobOp, enableJobOp } from '../control.js'
import { workflowTimerEscalationEnabled } from '../../../workflow-execution/src/recovery/timer-escalation.js'
import { isLegacyHrPollingJob, suppressHrPolling } from './hr-polling.js'

// Keep rollout policy at the package boundary. The engine still owns ordering,
// replay/collision checks, reservation and publication of the committed result.
export class Scheduler extends SchedulerEngine {
  constructor(deps) {
    super(deps)
    this.workflowTimerEscalationEnabled = workflowTimerEscalationEnabled(
      deps.workflowTimerEscalationEnabled === undefined ? this.store : deps,
    )
  }

  get doc() { return this._doc }
  set doc(snapshot) {
    this._doc = this.workflowTimerEscalationEnabled ? suppressHrPolling(snapshot) : snapshot
  }

  _reserve(candidate, onRejection = () => {}) {
    if (!this.workflowTimerEscalationEnabled) return super._reserve(candidate, onRejection)

    // Create a per-reservation view under the real store lock. Only the job
    // definitions are projected; the occurrence array is the actual write set.
    // Never swap the shared store while other runs are writing outcomes.
    const engine = this
    let masked = false
    const reservation = {
      store: {
        mutateDoc: reserve => this.store.mutateDoc(latest => {
          const job = latest.jobs.find(entry => entry.id === candidate.job.id)
          masked = job?.enabled && isLegacyHrPollingJob(job)
          return reserve(masked ? suppressHrPolling(latest) : latest)
        }),
      },
      nowMs: () => this.nowMs(),
      atCatchupGraceMs: this.atCatchupGraceMs,
      invoker: this.invoker,
      _evidence: event => this._evidence(event),
      _historyWrite: (...args) => this._historyWrite(...args),
      set doc(snapshot) { engine.doc = snapshot },
    }
    return super._reserve.call(reservation, candidate, reason => {
      onRejection(masked && reason === 'job_missing_or_disabled' ? 'hr_polling_disabled' : reason)
    })
  }

  async _changeJob(operation, ...args) {
    const result = await operation(this.store, ...args, {
      nowMs: this.nowMs(), workflowTimerEscalationEnabled: this.workflowTimerEscalationEnabled,
    })
    await this.load()
    return result
  }

  createJob(input) { return this._changeJob(createJobOp, input) }
  updateJob(id, patch) { return this._changeJob(updateJobOp, id, patch) }
  enableJob(id) { return this._changeJob(enableJobOp, id) }
}
