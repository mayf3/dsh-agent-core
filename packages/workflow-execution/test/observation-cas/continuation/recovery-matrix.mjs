import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { ExecutionLedger } from '../../../src/ledger.js'
import {
  engine, fixture, intent, detail, AGENT, T0, delivered, runEnded, ownerEvidence, VISIT, staleInput,
} from '../fixture.js'

// Generate traces, not expected verdicts. The independent checker rejects
// incomplete matrices, wrong first cuts and any subsequent authorization.
async function trace(kind, mode, drift) {
  const fx = fixture()
  const veto = drift === 'none'
  const other = 'agt_recovered'
  const original = kind === 'owner' ? 12 : 7
  const next = original + 1
  try {
    if (kind !== 'first') {
      const a = await delivered(fx.writer)
      if (kind === 'stale') assert.ok((await fx.writer.recordStaleSuperseded(staleInput(a))).committed)
      else await runEnded(fx.writer, a)
    }
    let actorCalls = 0
    fx.reader.resolveManagedAttempt = async () => ({ managed: false, agentId: AGENT })
    const start = engine(fx, {
      config: { staleNoProgressThresholdMs: 1000, retryDelayMs: 1000, automaticRecoveryEnabled: true },
      fetchDuePage: async () => ({ ok: true, items: [intent()] }),
      readOwnerAssistanceResumeEvidence: async () => ({ ok: true, evidence: ownerEvidence() }),
      resolvePrincipalToAgent: async () => ({ ok: true, agentId: actorCalls++ ? other : AGENT }),
      readInstanceDetail: async ({ agentId }) => detail(agentId === other ? next : original),
    })
    const p = await start.engine.pollOnce()
    await start.engine.stop()
    const [before] = await fx.reader.snapshotFresh()
    assert.equal(start.calls.delivers.length, 0)
    assert.equal(before.blockedCode, 'admission_target_changed')
    const first = {
      stage: p.admissions[0]?.action, phase: before.phase, reason: before.blockedCode,
      baseline: before.preDeliveryWorkflowStateVersion, generation: before.generation, prior: before.retryReason,
    }
    const reopened = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + 300 })
    let policyChecks = 0, feedReads = 0, truthChecks = 0
    reopened.resolveManagedAttempt = async () => { policyChecks++; return undefined }
    const hold = () => { truthChecks++; return false }
    const h = engine({ ...fx, reader: reopened, age: 300 }, {
      config: { automaticRecoveryEnabled: true },
      ...(veto ? { executionObserver: { reconcile() {}, inspect: hold, mayContinue: hold, canPlan: hold } } : {}),
      fetchDuePage: async () => { feedReads++; return { ok: true, items: [] } },
      resolvePrincipalToAgent: async () => ({ ok: true, agentId: other }),
      readInstanceDetail: async () => {
        const resp = detail(drift === 'none' ? original : next)
        if (drift === 'terminal') resp.body.detail.instance.is_terminal = true
        return resp
      },
    })
    const result = mode === 'manual'
      ? await h.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: 'SYNTHETIC' })
      : (await h.engine.pollOnce()).reconciled.recoveries[0]
    await h.engine.stop()
    const [after] = await fx.writer.snapshotFresh()
    const events = readFileSync(fx.writer.eventsFile, 'utf8').trim().split('\n').map(x => JSON.parse(x).kind)
    return { kind, mode, veto, drift, remote: true, first, reopened: {
      outcome: result?.outcome, evidence: result?.evidenceClass, after: after.phase,
      send: h.calls.delivers.length, feedReads, policyChecks, truthChecks,
      sameId: before.attemptId === after.attemptId, events,
    } }
  } finally { fx.cleanup() }
}

export async function* recoveryMatrix() {
  for (const kind of ['first', 'stale', 'owner']) {
    for (const mode of ['auto', 'manual']) {
      for (const drift of ['version', 'terminal']) yield await trace(kind, mode, drift)
    }
  }
  yield await trace('first', 'auto', 'none')
}

if (import.meta.main) {
  for await (const row of recoveryMatrix()) console.log(JSON.stringify(row))
}
