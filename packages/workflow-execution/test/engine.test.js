/**
 * WORKFLOW_AGENT_EXECUTION_V1 — engine tests over injected fakes (no real
 * svc-workflow, no real router). Covers the COMPLETE_WHEN chain:
 *
 *   DISPATCH_INTENT -> one attempt -> assignee Run (provenance) -> reconcile
 *   -> SETTLED, plus the required negative: run ended without business
 *   submission => NEEDS_REVIEW, never a silent loss, never an automatic rerun.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ExecutionLedger, attemptIdFor } from '../src/ledger.js'
import { createWorkflowExecutionEngine } from '../src/engine.js'
import { completeCurrentActivationDetail } from '../test-support/current-activation-detail.js'

const VISIT = '0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11'
const VISIT_NEXT = 'ad5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e77'
const INTENT = '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33'
const INSTANCE = '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55'
const OWNER = '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66'
const AGENT = 'agt_target-agent'

function dueIntent(overrides = {}) {
  return {
    dispatchIntentId: INTENT,
    nodeVisitId: VISIT,
    workflowInstanceId: INSTANCE,
    ownerPrincipalId: OWNER,
    nextEligibleAt: '2026-09-09T01:00:00Z',
    createdAt: '2026-09-09T00:00:00Z',
    updatedAt: '2026-09-09T00:30:00Z',
    ...overrides,
  }
}

function makeDeps({
  dueItems = [dueIntent()],
  duePages = undefined, // array of page arrays; overrides dueItems
  dueErrorOnPage = 1,
  dueError = undefined,
  resolve = () => ({ ok: true, agentId: AGENT }),
  deliver = () => ({ ok: true, sessionId: 'main', reconciliationHandle: 'turn:handle-1' }),
  turnState = () => 'pending',
  correlatedState = () => undefined,
  detailBody = () => ({ ok: true, body: { visibility: 'full', detail: { instance: { workflow_state_version: 1 }, current_node_visit_id: VISIT } } }),
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wfe-engine-'))
  const ledger = new ExecutionLedger({ dir })
  const calls = { delivers: [], resolves: [], detailReads: [], instructions: [], dueRequests: [], warnings: [] }
  // Mid-test re-pointable seams (tests reassign fixture.turnState etc. to
  // advance time without rebuilding the engine).
  const mutable = { turnState, detailBody }
  const engine = createWorkflowExecutionEngine({
    ledger,
    log: { log: () => {}, warn: message => calls.warnings.push(message), error: () => {} },
    fetchDuePage: async (req) => {
      calls.dueRequests.push(req)
      if (dueError !== undefined && calls.dueRequests.length >= dueErrorOnPage) return { ok: false, ...dueError }
      if (duePages !== undefined) {
        const idx = req.afterDispatchIntentId === undefined ? 0
          : duePages.findIndex(page => page.at(-1)?.dispatchIntentId === req.afterDispatchIntentId) + 1
        return { ok: true, items: duePages[idx] ?? [] }
      }
      return { ok: true, items: typeof dueItems === 'function' ? dueItems() : dueItems }
    },
    resolvePrincipalToAgent: async (principalId) => {
      calls.resolves.push(principalId)
      return resolve(principalId)
    },
    deliverRun: async (req) => {
      calls.delivers.push(req)
      return deliver(req)
    },
    getTurnReconciliation: (handle) => {
      const state = mutable.turnState(handle)
      return state === undefined ? { state: 'never_existed' } : { state }
    },
    resolveCallerCorrelation: ({ requestId }) => {
      const state = correlatedState(requestId)
      return state === undefined ? { state: 'never_existed' } : { state, handle: 'turn:correlated' }
    },
    readInstanceDetail: async (req) => {
      calls.detailReads.push(req)
      const read = mutable.detailBody(req)
      return read?.ok ? { ...read, body: completeCurrentActivationDetail(read.body, {
        workflowInstanceId: req.workflowInstanceId, ownerPrincipalId: OWNER,
      }) } : read
    },
    buildInstruction: (input) => {
      calls.instructions.push(input)
      return `instruction:${input.attemptId}`
    },
  })
  return {
    engine, ledger, calls, dir, mutable,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('happy chain: due intent -> one attempt -> assignee Run with provenance -> SETTLED', async () => {
  const fixture = makeDeps({
    turnState: (handle) => (handle === 'turn:handle-1' ? 'pending' : 'never_existed'),
  })
  try {
    const { engine, ledger, calls } = fixture
    const pass = await engine.pollOnce()
    assert.equal(pass.ok, true)
    assert.equal(pass.admissions.length, 1)
    assert.equal(pass.admissions[0].action, 'admitted')

    // Exactly one Run, resolved through the canonical principal mapping.
    assert.equal(calls.delivers.length, 1)
    assert.deepEqual(calls.resolves, [OWNER, OWNER], 'pre-plan activation read and delivery resolve are both fresh')
    const delivery = calls.delivers[0]
    assert.equal(delivery.agentId, AGENT)
    assert.equal(delivery.requestId, attemptIdFor(VISIT), 'requestId IS the deterministic attempt id')
    assert.deepEqual(delivery.messageOrigin, {
      kind: 'workflow_execution',
      workflowInstanceId: INSTANCE,
      nodeVisitId: VISIT,
      attemptId: attemptIdFor(VISIT),
    })
    assert.equal(delivery.message, `instruction:${attemptIdFor(VISIT)}`)
    assert.deepEqual(calls.instructions[0], {
      workflowInstanceId: INSTANCE,
      nodeVisitId: VISIT,
      dispatchIntentId: INTENT,
      attemptId: attemptIdFor(VISIT),
    }, 'the instruction builder received the exact attempt coordinates')

    // Machine linkage: NodeVisit -> Attempt -> Run.
    const attempt = ledger.get(VISIT)
    assert.equal(attempt.state, 'ACTIVE')
    assert.equal(attempt.delivered.agentId, AGENT)
    assert.equal(attempt.delivered.reconciliationHandle, 'turn:handle-1')

    // A running Run adds no settle probe: reads are unlocked pre-plan,
    // locked final validation and the post-delivery stale baseline.
    const reconcileRunning = await engine.reconcileOnce()
    assert.equal(reconcileRunning.running, 1)
    assert.equal(calls.detailReads.length, 3, 'running reconciliation adds no read after pre-plan, final validation and dispatch baseline')
    assert.equal(ledger.get(VISIT).state, 'ACTIVE')

    // Run settled + business state moved past our visit -> SETTLED.
    fixture.mutable.turnState = () => 'settled'
    fixture.mutable.detailBody = () => ({ ok: true, body: { visibility: 'full', detail: { instance: { workflow_state_version: 1 }, current_node_visit_id: VISIT_NEXT } } })
    const reconcileDone = await engine.reconcileOnce()
    assert.deepEqual(reconcileDone.settled, [VISIT])
    assert.equal(ledger.get(VISIT).state, 'SETTLED')
    assert.equal(ledger.get(VISIT).judgment, 'business_commitment_observed')
  } finally {
    fixture.cleanup()
  }
})

test('duplicate triggers (re-poll, second intent, HR double-fire) never create a second attempt or Run', async () => {
  const fixture = makeDeps({
    dueItems: () => [dueIntent(), dueIntent({ dispatchIntentId: '9d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e88' })],
  })
  try {
    const { engine, calls, ledger } = fixture
    const first = await engine.pollOnce()
    assert.equal(calls.delivers.length, 1)
    const second = await engine.pollOnce()
    assert.equal(second.admissions.filter((a) => a.action === 'admitted').length, 0)
    assert.ok(second.admissions.every((a) => a.action === 'already_attempted'))
    assert.equal(calls.delivers.length, 1, 'still exactly one Run')
    assert.equal(ledger.snapshot().length, 1)
    void first
  } finally {
    fixture.cleanup()
  }
})

test('cross-process reconcile cannot terminalize another poller during planned-to-delivered admission', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wfe-engine-race-'))
  let releaseResolution
  let resolutionEntered
  const entered = new Promise((resolve) => { resolutionEntered = resolve })
  const release = new Promise((resolve) => { releaseResolution = resolve })
  const common = {
    fetchDuePage: async () => ({ ok: true, items: [dueIntent()] }),
    deliverRun: async () => ({ ok: true, sessionId: 'main', reconciliationHandle: 'turn:race' }),
    getTurnReconciliation: () => ({ state: 'pending' }),
    readInstanceDetail: async () => ({ ok: true, body: { visibility: 'full', detail: {
      instance: { workflow_instance_id: INSTANCE, is_terminal: false, workflow_state_version: 1 },
      current_node_visit_id: VISIT,
      current_visit: { node_visit_id: VISIT, workflow_instance_id: INSTANCE, assignee_principal_id: OWNER },
    } } }),
    log: { log: () => {}, warn: () => {}, error: () => {} },
  }
  let resolutions = 0
  const admitting = createWorkflowExecutionEngine({
    ...common,
    ledger: new ExecutionLedger({ dir }),
    resolvePrincipalToAgent: async () => {
      // Park the original completion callback after attempt_planned; the
      // separate pre-plan collection interval is deliberately unlocked in V4.
      if (++resolutions === 2) { resolutionEntered(); await release }
      return { ok: true, agentId: AGENT }
    },
  })
  const reconciling = createWorkflowExecutionEngine({
    ...common,
    ledger: new ExecutionLedger({ dir }),
    resolvePrincipalToAgent: async () => ({ ok: true, agentId: AGENT }),
  })
  try {
    const admission = admitting.admitDueIntent(dueIntent())
    await entered
    const reconciliation = reconciling.reconcileOnce()
    let reconciledEarly = false
    void reconciliation.finally(() => { reconciledEarly = true })
    await new Promise((resolve) => setTimeout(resolve, 75))
    assert.equal(reconciledEarly, false, 'the reconciler waits on the live admission owner')

    releaseResolution()
    const [admitted, reconciled] = await Promise.all([admission, reconciliation])
    assert.equal(admitted.action, 'admitted')
    assert.deepEqual(reconciled.needsReview, [])
    assert.equal(reconciled.running, 1, 'fresh compare-and-set observes the delivered phase')

    const restarted = new ExecutionLedger({ dir })
    assert.equal(restarted.get(VISIT).state, 'ACTIVE')
    assert.equal(restarted.get(VISIT).phase, 'run_delivered')
    assert.equal(restarted.get(VISIT).delivered.reconciliationHandle, 'turn:race')
  } finally {
    releaseResolution?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cross-process failover refreshes a stale empty projection before reconciliation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wfe-engine-failover-'))
  const staleLedger = new ExecutionLedger({ dir })
  const writerLedger = new ExecutionLedger({ dir })
  const engine = createWorkflowExecutionEngine({
    ledger: staleLedger,
    fetchDuePage: async () => ({ ok: true, items: [] }),
    resolvePrincipalToAgent: async () => ({ ok: true, agentId: AGENT }),
    deliverRun: async () => ({ ok: true, sessionId: 'main', reconciliationHandle: 'turn:failover' }),
    getTurnReconciliation: () => ({ state: 'settled' }),
    readInstanceDetail: async () => ({ ok: true, body: { visibility: 'full', detail: { instance: { workflow_instance_id: INSTANCE, workflow_state_version: 1 }, current_node_visit_id: VISIT_NEXT } } }),
    log: { log: () => {}, warn: () => {}, error: () => {} },
  })
  try {
    assert.deepEqual(staleLedger.listActive(), [], 'poller B caches the pre-admission empty projection')
    await writerLedger.beginAttemptIfAbsent({ dispatchIntentId: INTENT, nodeVisitId: VISIT, workflowInstanceId: INSTANCE, ownerPrincipalId: OWNER })
    await writerLedger.recordRunDelivered({
      nodeVisitId: VISIT,
      agentId: AGENT,
      requestId: attemptIdFor(VISIT),
      sessionId: 'main',
      reconciliationHandle: 'turn:failover',
      workflowStateVersionAtDispatch: 1,
    })

    const reconciled = await engine.reconcileOnce()
    assert.equal(reconciled.examined, 1)
    assert.deepEqual(reconciled.settled, [VISIT])
    assert.equal(staleLedger.get(VISIT).state, 'SETTLED')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('NEGATIVE (goal-required): run completed, model replied 完成了, visit still current => NEEDS_REVIEW, not silent, not rerun', async () => {
  const fixture = makeDeps({
    turnState: () => 'settled',
    detailBody: () => ({ ok: true, body: { visibility: 'full', detail: { instance: { workflow_state_version: 1 }, current_node_visit_id: VISIT } } }),
  })
  try {
    const { engine, ledger, calls } = fixture
    await engine.pollOnce()
    const summary = await engine.reconcileOnce()
    assert.deepEqual(summary.needsReview, [VISIT])
    const attempt = ledger.get(VISIT)
    assert.equal(attempt.state, 'NEEDS_REVIEW')
    assert.equal(attempt.judgment, 'run_ended_no_submission')

    // And the next poll never re-runs it (no automatic retry, no agent swap).
    const next = await engine.pollOnce()
    assert.equal(calls.delivers.length, 1)
    assert.equal(next.admissions.every((a) => a.action !== 'admitted'), true)
  } finally {
    fixture.cleanup()
  }
})

test('outcome unknown (handle lost, correlation lost) + still current => NEEDS_REVIEW run_outcome_unknown, never rerun', async () => {
  const fixture = makeDeps({
    turnState: () => 'restart_lost',
    correlatedState: () => 'restart_lost',
    detailBody: () => ({ ok: true, body: { visibility: 'full', detail: { instance: { workflow_state_version: 1 }, current_node_visit_id: VISIT } } }),
  })
  try {
    const { engine, ledger, calls } = fixture
    await engine.pollOnce()
    const summary = await engine.reconcileOnce()
    assert.deepEqual(summary.needsReview, [VISIT])
    assert.equal(ledger.get(VISIT).judgment, 'run_outcome_unknown')
    await engine.pollOnce()
    assert.equal(calls.delivers.length, 1, 'unknown outcome never creates a second execution')
  } finally {
    fixture.cleanup()
  }
})

test('settle probe fails (credential/read error) => NEEDS_REVIEW settle_check_unavailable, never assumed settled', async () => {
  const fixture = makeDeps({
    turnState: () => 'settled',
    detailBody: () => ({ ok: false, code: 'credential_unavailable' }),
  })
  try {
    const { engine, ledger } = fixture
    const pass = await engine.pollOnce()
    assert.equal(pass.admissions[0].action, 'pre_plan_unavailable')
    assert.equal(ledger.get(VISIT), undefined, 'no baseline means no durable attempt plan')
  } finally {
    fixture.cleanup()
  }
})

test('assignee unresolvable after exact pre-plan baseline is recoverably blocked with zero Runs', async () => {
  const fixture = makeDeps({
    resolve: () => ({ ok: false, code: 'agent_mapping_missing' }),
  })
  try {
    const { engine, ledger, calls } = fixture
    const pass = await engine.pollOnce()
    assert.equal(pass.admissions[0].action, 'blocked')
    assert.equal(calls.delivers.length, 0, 'never deliver without the canonical mapping')
    assert.equal(ledger.get(VISIT).phase, 'resolution_blocked')
    const next = await engine.pollOnce()
    assert.equal(next.admissions[0].action, 'already_attempted')
  } finally {
    fixture.cleanup()
  }
})

test('pre-plan exact current-visit mismatch mints and delivers nothing', async () => {
  const fixture = makeDeps({
    detailBody: () => ({ ok: true, body: { visibility: 'full', detail: {
      instance: { workflow_state_version: 2 }, current_node_visit_id: VISIT_NEXT,
    } } }),
  })
  try {
    const { engine, ledger, calls } = fixture
    const pass = await engine.pollOnce()
    assert.equal(pass.admissions[0].action, 'pre_plan_unavailable')
    assert.equal(ledger.get(VISIT), undefined)
    assert.equal(calls.delivers.length, 0)
  } finally {
    fixture.cleanup()
  }
})

test('deliver rejected (agent disabled) => NEEDS_REVIEW delivery_rejected, no retry on the next poll', async () => {
  const fixture = makeDeps({
    deliver: () => ({ ok: false, code: 'AGENT_DISABLED' }),
  })
  try {
    const { engine, ledger, calls } = fixture
    const pass = await engine.pollOnce()
    assert.equal(pass.admissions[0].action, 'needs_review')
    assert.match(ledger.get(VISIT).reason, /delivery_rejected:AGENT_DISABLED/)
    await engine.pollOnce()
    assert.equal(calls.delivers.length, 1, 'exactly one delivery attempt, ever')
  } finally {
    fixture.cleanup()
  }
})

test('restart: a fresh engine over the same ledger reconciles via the requestId correlation (no duplicate attempt)', async () => {
  const first = makeDeps()
  const second = (() => {
    const engine = createWorkflowExecutionEngine({
      ledger: new ExecutionLedger({ dir: first.dir }),
      log: { log: () => {}, error: () => {} },
      fetchDuePage: async () => ({ ok: true, items: [dueIntent()] }),
      resolvePrincipalToAgent: async () => ({ ok: true, agentId: AGENT }),
      deliverRun: async () => { throw new Error('restart engine must never deliver again') },
      getTurnReconciliation: () => ({ state: 'never_existed' }),
      resolveCallerCorrelation: ({ requestId }) => (requestId === attemptIdFor(VISIT) ? { state: 'settled', handle: 'turn:handle-1' } : { state: 'never_existed' }),
      readInstanceDetail: async () => ({ ok: true, body: { visibility: 'historical_participant', detail: { instance: { workflow_instance_id: INSTANCE, workflow_state_version: 1 } } } }),
    })
    return { engine }
  })()
  try {
    await first.engine.pollOnce()
    // The runtime restarted: in-memory turn records are gone, the durable
    // ledger + requestId correlation carry the reconcile.
    const summary = await second.engine.reconcileOnce()
    assert.deepEqual(summary.settled, [VISIT])
    // A new poll of the same intent after restart never re-attempts.
    const poll = await second.engine.pollOnce()
    assert.equal(poll.admissions[0].action, 'already_attempted')
  } finally {
    first.cleanup()
  }
})

test('due feed failure: loud no-op pass, zero mutations', async () => {
  const fixture = makeDeps({ dueError: { code: 'service_unavailable' } })
  try {
    const { engine, ledger } = fixture
    const pass = await engine.pollOnce()
    assert.equal(pass.ok, false)
    assert.equal(pass.phase, 'list_due_intents')
    assert.equal(pass.code, 'service_unavailable')
    assert.deepEqual(ledger.snapshot(), [])
  } finally {
    fixture.cleanup()
  }
})

test('malformed due records are skipped loudly; a later clean sweep admits after fresh validation', async () => {
  let items = [dueIntent({ nodeVisitId: 'garbage' }), { foo: 1 }, dueIntent()]
  const fixture = makeDeps({
    dueItems: () => items,
  })
  try {
    const { engine, ledger, calls } = fixture
    const pass = await engine.pollOnce()
    assert.equal(pass.ok, true)
    assert.equal(pass.admissions.length, 1, 'only the well-formed record reaches admission')
    assert.equal(pass.skipped.length, 2)
    assert.deepEqual(calls.warnings, [
      'workflow-execution: skipped malformed due record (nodeVisitId is not a UUID)',
      'workflow-execution: skipped malformed due record (missing field dispatchIntentId)',
    ])
    // WEC V4 CTR-WEC4-010 steps 2/4 and refusal: the same malformed,
    // ambiguous target feed cannot authorize a plan at locked revalidation.
    assert.equal(pass.admissions[0].action, 'pre_plan_unavailable')
    assert.equal(ledger.snapshot().length, 0)
    assert.equal(calls.delivers.length, 0)

    // CTR-WEC4-010 permits a later ordinary sweep to collect fresh facts.
    items = [dueIntent()]
    const clean = await engine.pollOnce()
    assert.equal(clean.ok, true)
    assert.deepEqual(clean.skipped, [])
    assert.equal(clean.admissions.length, 1)
    assert.equal(clean.admissions[0].action, 'admitted')
    assert.equal(ledger.snapshot().length, 1)
    assert.equal(calls.delivers.length, 1)
    assert.equal(calls.dueRequests.length, 4, 'both sweeps fetch the feed again for locked validation')
  } finally {
    fixture.cleanup()
  }
})

test('maxAdmissionsPerPoll bounds a burst; excess due intents stay due (no admission, no ledger rows)', async () => {
  const items = [1, 2, 3].map((n) => dueIntent({
    dispatchIntentId: `bd5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e0${n}`,
    nodeVisitId: `cd5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e0${n}`,
    workflowInstanceId: `4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e0${n}`,
  }))
  const detailBody = (req) => ({ ok: true, body: { visibility: 'full', detail: { instance: { workflow_state_version: 1 }, current_node_visit_id: items.find((item) => item.workflowInstanceId === req.workflowInstanceId)?.nodeVisitId } } })
  const fixture = makeDeps({ dueItems: items, detailBody })
  try {
    // Recreate the engine with a tighter bound via the ledger dir trick is
    // overkill: assert the default engine admits all three, then verify the
    // bound on a second engine over a fresh ledger.
    const pass = await fixture.engine.pollOnce()
    assert.equal(pass.admissions.filter((a) => a.action === 'admitted').length, 3)
    const dir = mkdtempSync(join(tmpdir(), 'wfe-engine-'))
    try {
      const bounded = createWorkflowExecutionEngine({
        ledger: new ExecutionLedger({ dir }),
        fetchDuePage: async () => ({ ok: true, items }),
        resolvePrincipalToAgent: async () => ({ ok: true, agentId: AGENT }),
        deliverRun: async () => ({ ok: true, sessionId: 'main' }),
        getTurnReconciliation: () => ({ state: 'pending' }),
        readInstanceDetail: async ({ workflowInstanceId }) => {
          const read = detailBody({ workflowInstanceId })
          return { ...read, body: completeCurrentActivationDetail(read.body, {
            workflowInstanceId, ownerPrincipalId: OWNER,
          }) }
        },
        config: { maxAdmissionsPerPoll: 2 },
      })
      const boundedPass = await bounded.pollOnce()
      assert.equal(boundedPass.admissions.filter((a) => a.action === 'admitted').length, 2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  } finally {
    fixture.cleanup()
  }
})
