// Run inside an isolated archive of B; only the Router and service reads are fixtures.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [root] = process.argv.slice(2)
const { mountWorkflowExecutionRuntime } = await import(pathToFileURL(
  join(root, 'packages/production-runtime/src/workflow-execution-runtime.js')))
const intent = {
  nodeVisitId: '0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11',
  dispatchIntentId: '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33',
  workflowInstanceId: '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55',
  ownerPrincipalId: '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66',
  nextEligibleAt: '2026-09-09T01:00:00Z',
  createdAt: '2026-09-09T00:00:00Z',
  updatedAt: '2026-09-09T00:30:00Z',
}
const agentId = 'agt_target-agent'
const handle = 'turn:fixture'
const services = {
  agentPrincipalResolutionAccess: { handlers: { agent_resolve_principal: {
    resolve: async () => ({ ok: true, result: { agentId } }),
  } } },
  brokerGateway: { async execute({ capabilityId }) {
    if (capabilityId === 'workflow_owner_obligation') {
      return { ok: false, error: { code: 'owner_obligation_not_managed' } }
    }
    if (capabilityId === 'workflow_dispatch_intents') {
      return { ok: true, result: { items: [{ ...intent, readinessStatus: 'READY' }] } }
    }
    assert.equal(capabilityId, 'workflow_instance_detail')
    return { ok: true, result: { visibility: 'full', detail: {
      instance: { workflow_instance_id: intent.workflowInstanceId, workflow_state_version: 1, is_terminal: false },
      current_node_visit_id: intent.nodeVisitId,
      current_visit: { node_visit_id: intent.nodeVisitId, workflow_instance_id: intent.workflowInstanceId,
        assignee_principal_id: intent.ownerPrincipalId },
    } } }
  } },
}

const outcomes = {}
for (const branch of ['returned', 'unknownWithHandle', 'unknownWithoutHandle']) {
  const dir = join(root, 'workflow-' + branch)
  mkdirSync(dir)
  const events = () => readFileSync(join(dir, 'attempts.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line))
  let calls = 0
  let returnedNormally
  async function fixtureDelivery(request) {
    calls += 1
    const atCall = events().filter(e => e.nodeVisitId === intent.nodeVisitId &&
      e.workflowInstanceId === intent.workflowInstanceId)
    assert.deepEqual(atCall.map(e => e.kind), ['attempt_planned', 'delivery_started'])
    assert.equal(atCall[0].attemptId, request.requestId)
    if (branch === 'returned') {
      return { accepted: true, sessionId: 'main', reconciliationHandle: handle, messageId: 'fixture-message' }
    }
    throw Object.assign(new Error('fixture response unavailable'), { envelope: 'outcome_unknown' },
      branch === 'unknownWithHandle' ? { reconciliationHandle: handle } : {})
  }
  const router = {
    getTurnReconciliation: () => ({ state: 'pending' }),
    async deliver(request) {
      try {
        const receipt = await fixtureDelivery(request)
        returnedNormally = true
        return receipt
      } catch (error) {
        returnedNormally = false
        throw error
      }
    },
  }
  const runtime = mountWorkflowExecutionRuntime({
    ctx: { get: key => services[key] }, layout: { workflowExecutionDir: dir }, router,
    log: { log() {}, warn() {}, error() {} }, config: { pollerAgentId: 'agt_fixture-poller' },
  })
  try {
    const result = await runtime.engine.admitDueIntent(intent)
    assert.equal(result.action, branch === 'unknownWithoutHandle' ? 'needs_review' : 'admitted')
    const journal = events()
    const completed = journal.filter(e => ['run_delivered', 'delivery_failed'].includes(e.kind))
    assert.equal(completed.length, 1)
    const event = completed[0]
    assert.equal(calls, 1)
    assert.equal(event.kind, branch === 'unknownWithoutHandle' ? 'delivery_failed' : 'run_delivered')
    assert.equal(event.messageId, branch === 'returned' ? 'fixture-message' : undefined)
    assert.equal(event.reconciliationHandle, branch === 'unknownWithoutHandle' ? undefined : handle)
    assert.equal(returnedNormally, branch === 'returned')
    outcomes[branch] = { action: result.action, event: event.kind, calls, has_message_id: !!event.messageId,
      handle: event.reconciliationHandle ?? null, router_returned_normally: returnedNormally }
  } finally {
    await runtime.stop()
  }
}
console.log(JSON.stringify(outcomes))
