// Four independent observations of a synthetic assignee, through the real
// runtime, execution ledger and due sweep. No live target or service.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mountWorkflowExecutionRuntime } from '../../src/workflow-execution-runtime.js'
import { detail, intent, AGENT, OWNER, INSTANCE, VISIT } from '../../../workflow-execution/test/observation-cas/fixture.js'

const OTHER = 'agt_other_actor', SCHEDULER = 'agt_scheduler', LEGACY = 'agt_other_schedule'
for (const managed of [false, true]) {
  for (const [label, changes, action] of [
    ['stable', {}, 'admitted'],
    ['policy unavailable', { 1: null }, 'pre_plan_unavailable'],
    ['missing capture', { 2: null }, 'pre_plan_unavailable'],
    ['empty capture', { 2: '' }, 'pre_plan_unavailable'],
    ['capture differs', { 2: OTHER }, 'pre_plan_unavailable'],
    ['policy changed', { 3: OTHER, 4: OTHER }, 'pre_plan_unavailable'],
    ['same policy class on different target', { 3: OTHER }, 'pre_plan_unavailable'],
    ['after plan changed', { 4: OTHER }, 'blocked'],
    ['after plan unavailable', { 4: null }, 'blocked'],
  ]) {
    test((managed ? 'managed' : 'ordinary') + ' assignee boundary: ' + label, async t => {
      const dir = mkdtempSync(join(tmpdir(), 'attempt-boundary-'))
      const resolutions = [], sent = [], details = [], policy = []
      const services = {
        agentPrincipalResolutionAccess: { handlers: { agent_resolve_principal: {
          async resolve({ principalId }, { callerAgentId }) {
            resolutions.push([principalId, callerAgentId])
            const step = resolutions.length
            const agentId = Object.hasOwn(changes, step) ? changes[step] : AGENT
            return agentId === null ? { ok: false, error: { code: 'unavailable' } } : { ok: true, result: { agentId } }
          },
        } } },
        brokerGateway: { async execute({ capabilityId }, { agentId }) {
          if (capabilityId === 'workflow_dispatch_intents') {
            return { ok: true, result: { items: [{ ...intent(), readinessStatus: 'READY' }] } }
          }
          if (capabilityId === 'workflow_owner_obligation') {
            policy.push(agentId)
            if (managed) return { ok: true, result: { version: 1, workflowInstanceId: INSTANCE,
              managedKind: 'REVIEW', state: 'ACTIVE', currentNode: { nodeVisitId: VISIT } } }
            return { ok: false, error: { code: 'owner_obligation_not_managed' } }
          }
          if (capabilityId === 'workflow_instance_detail') {
            details.push(agentId)
            // A view may be readable by multiple actors. That conveys no right
            // to combine a policy for one and a detail for another.
            return { ok: true, result: detail(7).body }
          }
          throw Error('unexpected business call')
        } },
      }
      const runtime = mountWorkflowExecutionRuntime({
        ctx: { get: k => services[k] }, layout: { workflowExecutionDir: dir },
        config: { pollerAgentId: LEGACY, systemPollerAgentId: SCHEDULER, dedicatedPollerEnabled: true,
          sessionMode: 'main', pollGovernEnabled: false, maxAttemptsPerVisit: 6 },
        log: { log() {}, warn() {}, error() {} },
        router: {
          async deliver(request) {
            sent.push(request.agentId)
            return { sessionId: 'main', messageId: 'local', reconciliationHandle: 'turn' }
          },
          getTurnReconciliation: () => ({ state: 'running' }),
          resolveCallerCorrelation: () => ({ state: 'never_existed' }),
        },
      })
      t.after(async () => { await runtime.stop(); rmSync(dir, { recursive: true, force: true }) })
      const pass = await runtime.engine.pollOnce()
      const rows = await runtime.ledger.snapshotFresh()
      assert.deepEqual(sent, action === 'admitted' ? [AGENT] : [])
      assert.equal(pass.admissions[0].action, action)
      assert.ok(resolutions.every(([p, a]) => p === OWNER && a === SCHEDULER))
      assert.ok(details.every(a => a === AGENT))
      if (action === 'pre_plan_unavailable') {
        assert.deepEqual(rows, [])
        if (Object.hasOwn(changes, 2)) assert.deepEqual(details, [])
        for (const k of Object.keys(changes)) delete changes[k]
        const again = await runtime.engine.pollOnce()
        // If the mapping is now stable a new, complete capture may succeed.
        assert.equal(again.admissions[0].action, 'admitted')
        assert.deepEqual(sent, [AGENT])
        return
      }
      assert.deepEqual(policy, [AGENT, AGENT])
      assert.equal(rows.length, 1)
      assert.equal(resolutions.length, 4)
      if (action === 'blocked') {
        assert.equal(rows[0].phase, 'resolution_blocked')
        assert.equal(rows[0].deliveryStartedAtMs, undefined)
        const wal = readFileSync(runtime.ledger.eventsFile, 'utf8').trimEnd().split('\n').map(JSON.parse)
        assert.deepEqual(wal.map(e => e.kind), ['attempt_planned', 'resolution_blocked'])
        assert.equal(wal[0].attemptId, rows[0].attemptId)
        assert.equal(rows[0].preDeliveryWorkflowStateVersion, 7)
      } else {
        assert.equal(rows[0].delivered.agentId, AGENT)
      }
    })
  }
}
