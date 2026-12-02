// WPB R2-A port 反 no-op 回归（B3 admission-pause 语义移植验证）：
// itops 暂停必须真实阻断新 admission（paused:true / 零新投递），resume 后恢复；
// 依赖门未就绪必须推迟（deferred_dependency / 零 mint），就绪后放行并复用门内身份；
// recovery observation 必须随 delivery_started 围栏持久化。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AdmissionPauseControl, ExecutionLedger, createWorkflowExecutionEngine } from '../src/index.js'

const intent = (n) => ({
  dispatchIntentId: `11111111-1111-4111-8111-11111111111${n}`,
  nodeVisitId: `22222222-2222-4222-8222-22222222222${n}`,
  workflowInstanceId: '33333333-3333-4333-8333-333333333333',
  ownerPrincipalId: '44444444-4444-4444-8444-444444444444',
  nextEligibleAt: '2026-11-04T00:00:00Z', createdAt: '2026-11-04T00:00:00Z', updatedAt: '2026-11-04T00:00:00Z',
})

/** Owner-resume plan 收集要求的 full activation detail（detailMatchesActivation 全键）。 */
const detailBody = (it) => ({
  visibility: 'full',
  detail: {
    instance: { workflow_instance_id: it.workflowInstanceId, is_terminal: false, workflow_state_version: 1 },
    current_node_visit_id: it.nodeVisitId,
    current_visit: { node_visit_id: it.nodeVisitId, workflow_instance_id: it.workflowInstanceId, assignee_principal_id: it.ownerPrincipalId },
  },
})

test('supported admission pause persists, drains in-flight delivery, and resumes admission', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'admission-pause-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const controlFile = join(dir, 'admission-control.json')
  const control = new AdmissionPauseControl({ file: controlFile, now: () => 10 })
  const ledger = new ExecutionLedger({ dir })
  let due = [intent(1)]
  let current = due[0]
  let releaseDelivery
  let delivered = 0
  const engine = createWorkflowExecutionEngine({
    ledger, admissionControl: control,
    fetchDuePage: async () => { current = due[0]; return { ok: true, items: due } },
    resolvePrincipalToAgent: async () => ({ ok: true, agentId: 'agt_target' }),
    deliverRun: async () => {
      delivered += 1
      if (delivered === 1) await new Promise((resolve) => { releaseDelivery = resolve })
      return { ok: true, sessionId: 'main', reconciliationHandle: `turn:${delivered}` }
    },
    getTurnReconciliation: () => ({ state: 'pending' }),
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    readInstanceDetail: async () => ({ ok: true, body: detailBody(current) }),
  })
  const inFlight = engine.pollOnce()
  // setTimeout（而非 setImmediate）：避免 check 阶段自我续期饿死 timer/I/O 阶段。
  for (let i = 0; i < 500 && typeof releaseDelivery !== 'function'; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(typeof releaseDelivery === 'function', 'delivery must start before pause')
  assert.deepEqual(engine.pauseAdmission('itops-window'), { paused: true, reason: 'itops-window', updatedAtMs: 10 })
  assert.equal(new AdmissionPauseControl({ file: controlFile }).isPaused(), true)
  releaseDelivery()
  await inFlight
  due = [intent(2)]
  const pausedPass = await engine.pollOnce()
  assert.equal(pausedPass.paused, true)
  assert.equal(delivered, 1)
  assert.deepEqual(engine.resumeAdmission(), { paused: false, reason: null, updatedAtMs: 10 })
  const resumedPass = await engine.pollOnce()
  assert.notEqual(resumedPass.paused, true)
  const admitted = resumedPass.admissions.find((a) => a.action === 'admitted')
  assert.ok(admitted, 'resume must admit the next due intent')
  assert.equal(delivered, 2)
})

test('dependency gate defers without mint and ready gate reuses the resolved agent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dependency-gate-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const ledger = new ExecutionLedger({ dir })
  const it = intent(1)
  let gateReady = false
  const resolved = []
  let delivered = 0
  const engine = createWorkflowExecutionEngine({
    ledger,
    fetchDuePage: async () => ({ ok: true, items: [it] }),
    prepareAdmission: async () => (gateReady ? { ready: true, agentId: 'agt_gated' } : { ready: false, reason: 'credential_absent', nextCheckAt: 1 }),
    resolvePrincipalToAgent: async () => { resolved.push(1); return { ok: true, agentId: 'agt_direct' } },
    deliverRun: async (request) => { delivered += 1; return { ok: true, sessionId: 'main', agentId: request.agentId, reconciliationHandle: `turn:${delivered}` } },
    getTurnReconciliation: () => ({ state: 'pending' }),
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    readInstanceDetail: async () => ({ ok: true, body: detailBody(it) }),
  })
  const deferredPass = await engine.pollOnce()
  const deferred = deferredPass.admissions.find((a) => a.action === 'deferred_dependency')
  assert.ok(deferred, 'deferred_dependency action expected')
  assert.equal(deferred.reason, 'credential_absent')
  assert.equal(deferred.nextCheckAt, 1)
  assert.equal(delivered, 0)
  assert.equal(ledger.get(it.nodeVisitId), undefined)
  gateReady = true
  const readyPass = await engine.pollOnce()
  const admitted = readyPass.admissions.find((a) => a.action === 'admitted')
  assert.ok(admitted, 'admitted action expected after gate ready')
  assert.equal(admitted.agentId, 'agt_gated')
  assert.equal(delivered, 1)
  // owner-resume plan 的 capture 仍会做一次计划解析；admission 本体必须复用门内身份
  //（由 admitted.agentId === 'agt_gated' 证明，未走 agt_direct）。
  assert.ok(resolved.length <= 1, 'admission must reuse the gate-resolved agent')
})

test('recovery observation rides the delivery_started fence and persists on the attempt', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-observation-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const ledger = new ExecutionLedger({ dir })
  const it = intent(1)
  const seen = []
  const engine = createWorkflowExecutionEngine({
    ledger,
    fetchDuePage: async () => ({ ok: true, items: [it] }),
    prepareRecoveryObservation: (attempt, request) => {
      seen.push({ attemptId: attempt.attemptId, requestId: request.requestId })
      return {
        domain: 'wpb-m5', instance: attempt.workflowInstanceId, visit: attempt.nodeVisitId, fact: attempt.attemptId,
        generation: attempt.generation ?? 1, operationKey: 'op', payloadHash: 'a'.repeat(64),
        sourceRef: `workflow-attempt:${attempt.dispatchIntentId}:${attempt.attemptId}`,
      }
    },
    resolvePrincipalToAgent: async () => ({ ok: true, agentId: 'agt_target' }),
    deliverRun: async () => ({ ok: true, sessionId: 'main', reconciliationHandle: 'turn:1' }),
    getTurnReconciliation: () => ({ state: 'pending' }),
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    readInstanceDetail: async () => ({ ok: true, body: detailBody(it) }),
  })
  await engine.pollOnce()
  assert.equal(seen.length, 1)
  const attempt = ledger.get(it.nodeVisitId)
  assert.ok(attempt?.deliveryStartedAtMs !== undefined)
  assert.equal(attempt?.recoveryObservation?.domain, 'wpb-m5')
  assert.equal(attempt?.recoveryObservation?.fact, attempt?.attemptId)
})
