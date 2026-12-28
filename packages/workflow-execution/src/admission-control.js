import { normalizeDueIntent } from './judgment.js'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const OPEN = Object.freeze({ paused: false, reason: null, updatedAtMs: null })

export class AdmissionPauseControl {
  constructor({ file, now = () => Date.now() }) {
    if (typeof file !== 'string' || file === '') throw new TypeError('admission-control: file is required')
    this.file = file
    this.now = now
    this.state = this.#load()
  }

  #load() {
    try {
      const value = JSON.parse(readFileSync(this.file, 'utf8'))
      if (value?.paused === true) return { paused: true, reason: value.reason ?? 'operator_pause', updatedAtMs: value.updatedAtMs ?? null }
    } catch { /* absent/invalid control starts open; caller can fail closed at composition boundary */ }
    return { ...OPEN }
  }

  #persist(next) {
    mkdirSync(dirname(this.file), { recursive: true })
    const temp = `${this.file}.tmp-${process.pid}`
    writeFileSync(temp, `${JSON.stringify(next)}\n`, 'utf8')
    renameSync(temp, this.file)
    this.state = next
    return this.status()
  }

  status() { return { ...this.state } }
  isPaused() { return this.state.paused === true }
  // Updated atomically on each published change. Even a pause/resume
  // inside one clock tick must end the previous confirmation interval.
  captureOpen() {
    const state = this.state
    return () => state === this.state && !this.isPaused()
  }
  pause(reason = 'operator_pause') {
    if (typeof reason !== 'string' || reason === '') throw new TypeError('admission-control: pause reason is required')
    return this.#persist({ paused: true, reason, updatedAtMs: this.now() })
  }
  resume() { return this.#persist({ paused: false, reason: null, updatedAtMs: this.now() }) }
}

// CTR-WAE-001b: every discovery still starts at page one. This one
// in-process fingerprint per budget affects probe order only. It is never
// a cursor, an admission fact, or evidence that a missing page was empty.
const interruptedPrefix = new WeakMap()

function beginProbeRotation(owner) {
  const budget = owner.begin()
  const visible = createHash('sha256')
  return {
    budget,
    take(intent) {
      // Include even rotated and deferred rows, in original feed order.
      // normalizeDueIntent fixes the field order and canonical identity.
      visible.update(JSON.stringify(intent) + '\n')
      return budget.take(intent.nodeVisitId)
    },
    interrupt() {
      if (!budget.stats.scanned && !budget.stats.rotated && !budget.stats.deferred) return
      const stamp = visible.digest('hex')
      // A first interruption preserves the head retry. Seeing the same
      // prefix fail again advances the existing probe cycle within it.
      if (interruptedPrefix.get(owner) === stamp) budget.finish()
      interruptedPrefix.set(owner, stamp)
    },
    complete() {
      interruptedPrefix.delete(owner)
      budget.finish()
    },
  }
}

/** Sweep a single due feed. Readiness controls scheduling only. */
export async function runAdmissionSweep({
  reconcileOnce, control, admissionBudget, isStopped, fetchDuePage,
  pageLimit, prepareAdmission, resolvePrincipalToAgent, admitDueIntent, log,
}) {
  const reconciled = await reconcileOnce()
  const settledThisPass = new Set(reconciled?.staleReentry ?? [])
  // WPB R2-A port：itops 暂停 = 仅阻断新 admission（reconcile/settle 照常）。
  if (control.isPaused()) {
    return { ok: true, paused: true, reconciled, admissions: [], skipped: [], pages: 0, admissionBudget: { paused: true } }
  }
  const admissions = []
  const skipped = []
  let pages = 0
  const rotation = beginProbeRotation(admissionBudget)
  const { budget } = rotation
  let boundReached = false
  let boundSkipped = 0
  let cursor
  let drainedEarly = false
  const seenTuples = new Set()
  while (true) {
    if (isStopped()) {
      drainedEarly = true
      break
    }
    let page
    try {
      page = await fetchDuePage({ limit: pageLimit, ...cursor })
    } catch (error) {
      rotation.interrupt()
      throw error
    }
    if (page?.ok !== true || !Array.isArray(page.items) || page.items.length > pageLimit) {
      rotation.interrupt()
      return { ok: false, phase: 'list_due_intents', code: page?.code ?? 'invalid_due_page', reconciled, admissions, skipped, pages, drainedEarly }
    }
    pages += 1
    const items = page.items
    const exhausted = items.length < pageLimit
    const last = items[items.length - 1]
    if (!exhausted && (last === null || typeof last !== 'object'
      || typeof last.nextEligibleAt !== 'string' || last.nextEligibleAt === ''
      || typeof last.dispatchIntentId !== 'string' || last.dispatchIntentId === '')) {
      rotation.interrupt()
      log.error?.('workflow-execution: due-feed cursor protocol violation (full page without a well-formed last record) — sweep stopped')
      return { ok: false, phase: 'due_feed_cursor', code: 'cursor_protocol_violation', reconciled, admissions, skipped, pages }
    }
    // Validate the whole page before WEC: any earlier tuple makes this
    // scan non-advancing. A later poll gets a new Set and starts at page one.
    for (const raw of items) {
      const tuple = JSON.stringify([raw?.nextEligibleAt, raw?.dispatchIntentId])
      if (seenTuples.has(tuple)) {
        rotation.interrupt()
        log.error?.('workflow-execution: due-feed repeated tuple — sweep stopped before page admission')
        return { ok: false, phase: 'due_feed_cursor', code: 'cursor_not_advancing', reconciled, admissions, skipped, pages }
      }
    }
    for (const raw of items) seenTuples.add(JSON.stringify([raw?.nextEligibleAt, raw?.dispatchIntentId]))
    for (const raw of items) {
      const normalized = normalizeDueIntent(raw)
      if (!normalized.ok) {
        skipped.push({ reason: normalized.reason })
        log.warn?.(`workflow-execution: skipped malformed due record (${normalized.reason})`)
        continue
      }
      if (!rotation.take(normalized.intent)) {
        boundReached = true
        boundSkipped += 1
        continue
      }
      // Dependency readiness can defer minting. Its identity may be stale at admission.
      if (control.isPaused()) {
        admissions.push({ action: 'paused', nodeVisitId: normalized.intent.nodeVisitId })
        continue
      }
      let debtOnly
      if (prepareAdmission !== undefined) {
        let dependency
        try { dependency = await prepareAdmission({ intent: normalized.intent, resolvePrincipalToAgent }) }
        catch { dependency = { ready: false, reason: 'dependency_state_unavailable' } }
        if (dependency?.ready !== true || control.isPaused()) {
          admissions.push({
            action: 'deferred_dependency',
            nodeVisitId: normalized.intent.nodeVisitId,
            reason: dependency?.ready === true ? 'admission_paused' : dependency?.reason ?? 'dependency_unknown',
            ...(dependency?.nextCheckAt === undefined ? {} : { nextCheckAt: dependency.nextCheckAt }),
          })
          budget.recordResult('deferred_dependency')
          continue
        }
        debtOnly = dependency.debtOnly
      }
      try {
        const result = await admitDueIntent(normalized.intent, budget.recordCreated,
          settledThisPass.has(normalized.intent.nodeVisitId), debtOnly)
        if (result.action === 'attempt_limit_reached') settledThisPass.add(normalized.intent.nodeVisitId)
        admissions.push(result)
        budget.recordResult(result.action)
      } catch (error) {
        log.error?.(`workflow-execution: admission error: ${error?.message ?? error}`)
        admissions.push({ action: 'engine_error', error: String(error?.message ?? error) })
        budget.recordUnknown()
      }
    }
    if (exhausted) break
    cursor = { afterNextEligibleAt: last.nextEligibleAt, afterDispatchIntentId: last.dispatchIntentId }
  }
  if (!drainedEarly) rotation.complete()
  if (boundReached) {
    log.warn?.(`workflow-execution: bounded admission probes (${JSON.stringify(budget.stats)}); ${boundSkipped} due intents deferred to a later probe rotation`)
  }
  return { ok: true, reconciled, admissions, skipped, pages, admissionBudget: { ...budget.stats } }
}
