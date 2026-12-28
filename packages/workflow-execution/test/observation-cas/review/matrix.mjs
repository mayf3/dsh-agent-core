import { nativeSamples } from './restart/native.mjs'
import { samples, routes } from './receipts.mjs'
import assert from 'node:assert/strict'
import { attemptIdFor } from '../../../src/attempt-identity.js'
import { readbackIdentity } from '../../../src/recovery/readback-ledger.js'
import { mayNotify, reviewDuty } from '../../../src/recovery/review.js'
import { AGENT, VISIT, snapshot } from '../fixture.js'
import { interrupted } from './interrupted-turn.mjs'

// Seed with the actual projection from a reopened, three-generation WAL.
// Vary raw evidence, never synthesize the expected decision here.
let cleanup
try {
  const f = await interrupted({ after(hook) { cleanup = hook } })
  const pass = f.open({ escalateAttemptLimit: undefined })
  await pass.engine.reconcileOnce()
  const seed = (await snapshot(pass.ledger)).attempts[0]
  assert.equal(seed.readback.lastResult, 'still_current')
  assert.equal(readbackIdentity(seed).expectedReadbackRevision, 2)
  let outcomes = ''
  for (let mask = 0; mask < 4096; ++mask) {
    const a = structuredClone(seed)
    if (mask & 1) a.judgment = 'run_outcome_unknown'
    if (mask & 2) {
      a.generation = a.dispatchCount = 2
      a.previousAttemptId = attemptIdFor(VISIT, 1)
      a.attemptId = a.delivered.requestId = attemptIdFor(VISIT, 2)
    }
    if (mask & 4) a.escalation = { reason: 'ATTEMPTS_EXHAUSTED' }
    if (mask & 16) a.delivered.requestId = a.previousAttemptId
    if (mask & 32) a.workflowStateVersionAtDispatch = 0
    if (mask & 64) a.readback.observationBaseline.version++
    if (mask & 128) a.readback.lastResult = 'unavailable'
    const latest = structuredClone(a)
    if (mask & 2048) latest.readback.revision++
    const evidence = {
      consumer: mask & 8 ? 'timer' : 'ordinary',
      policy: { managed: false, limit: 3, agentId: mask & 256 ? 'agt_other-agent' : AGENT },
      target: { ok: true, agentId: AGENT }, active: !(mask & 512), unlocked: !(mask & 1024), latest,
    }
    outcomes += mayNotify(a, evidence) ? '1' : '0'
  }
  const decisions = []
  for (const judgment of [null, 'run_ended_no_submission', 'settle_check_unavailable', 'run_outcome_unknown']) {
    for (const retryReason of [undefined, 'owner_assistance_resolved']) {
      for (const escalation of [undefined, { reason: 'ATTEMPTS_EXHAUSTED' }]) {
        decisions.push(reviewDuty({ ...seed, judgment, retryReason, escalation,
          state: judgment === null ? 'ACTIVE' : 'NEEDS_REVIEW' }))
      }
    }
  }
  console.log(JSON.stringify({ outcomes, decisions, samples: await samples(seed), routes: await routes(seed),
    admissions: await nativeSamples() }))
} finally {
  cleanup?.()
}
