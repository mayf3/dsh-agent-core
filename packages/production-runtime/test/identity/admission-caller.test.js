// Real mount, policy, fresh approval gate, admission WAL and poll. The caller
// is observable at each transport. No live credentials, Router or work.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mountWorkflowExecutionRuntime } from '../../src/workflow-execution-runtime.js'
import { intent, detail, AGENT, OWNER, VISIT, INSTANCE } from '../../../workflow-execution/test/observation-cas/fixture.js'

const system = 'agt_system_poller'
const legacy = 'agt_legacy_poller'

for (const [name,enabled,configured,configuredSystem,expected] of [
  ['dedicated only',true,'',system,system],
  ['both',true,legacy,system,system],
  ['legacy',false,legacy,system,legacy],
  ['distinct required',true,legacy,legacy,null],
  ['missing dedicated',true,legacy,'',null],
  ['reserved HR',true,legacy,'agt_hr-agent',null],
  ['none',false,'',system,null],
]) {
  for (const ob of (expected ? ['ordinary','managed','unavailable','denied'] : ['ordinary'])) {
    test('admission caller '+name+', obligation '+ob, async t => {
      const dir = mkdtempSync(join(tmpdir(),'admission-caller-'))
      const calls = [], resolutions = [], sent = []
      const services = {
        brokerGateway: { execute: async ({ capabilityId, operation }, { agentId }) => {
          calls.push({ capabilityId, operation, agentId })
          if (capabilityId === 'workflow_dispatch_intents') {
            return { ok: true, result: { items: [{ ...intent(), readinessStatus: 'READY' }] } }
          }
          if (capabilityId === 'workflow_owner_obligation') {
            if (ob === 'managed') return { ok: true, result: {
              version: 1, workflowInstanceId: INSTANCE, managedKind: 'REVIEW',
              state: 'ACTIVE', currentNode: { nodeVisitId: VISIT },
            } }
            return { ok: false, error: { code: ob === 'ordinary' ? 'owner_obligation_not_managed' : 'unavailable' } }
          }
          if (capabilityId === 'workflow_instance_detail') return { ok: true, result: detail(7).body }
          return { ok: false }
        } },
        agentPrincipalResolutionAccess: { handlers: { agent_resolve_principal: {
          resolve: async ({ principalId }, { callerAgentId }) => {
            resolutions.push({ principalId, callerAgentId })
            if (callerAgentId !== expected || ob === 'denied') return { ok: false, error: { code: 'refused' } }
            return { ok: true, result: { agentId: AGENT } }
          },
        } } },
      }
      const config = { pollerAgentId: configured, systemPollerAgentId: configuredSystem,
        dedicatedPollerEnabled: enabled, sessionMode: 'main', maxAttemptsPerVisit: 6, pollGovernEnabled: false }
      const h = mountWorkflowExecutionRuntime({ ctx: { get: key => services[key] }, config,
        layout: { workflowExecutionDir: dir }, log: { log() {}, warn() {}, error() {} },
        router: {
          async deliver(request, { messageOrigin }) {
            sent.push({ request, messageOrigin })
            return { sessionId: 'main', messageId: 'test-message', reconciliationHandle: 'test-turn' }
          },
          getTurnReconciliation: () => ({ state: 'running' }),
          resolveCallerCorrelation: () => ({ state: 'never_existed' }),
        },
      })
      t.after(async () => { await h.stop(); rmSync(dir, { recursive: true, force: true }) })
      // Admission and fetch must use the same startup decision even if a
      // mutable caller-supplied configuration is later changed.
      config.pollerAgentId = 'agt_late_override'
      assert.equal(h.enabled, expected !== null)
      await h.engine.pollOnce()
      if (!expected) {
        assert.deepEqual([sent,calls,resolutions],[[],[],[]])
        return
      }
      assert.equal(h.dueCaller, expected)
      assert.ok(calls.some(x => x.capabilityId === 'workflow_dispatch_intents' && x.agentId === expected))
      assert.ok(resolutions.length > 0)
      for (const row of resolutions) assert.deepEqual(row,{ principalId: OWNER, callerAgentId: expected })
      for (const call of calls.filter(x => x.operation === 'read')) assert.equal(call.agentId, AGENT)
      const rows = await h.ledger.snapshotFresh()
      const accepted = ['ordinary','managed'].includes(ob)
      assert.equal(rows.length, accepted ? 1 : 0)
      assert.equal(sent.length, rows.length)
      if (accepted) {
        assert.equal(sent[0].request.agentId, AGENT)
        assert.equal(sent[0].messageOrigin.attemptId, rows[0].attemptId)
        assert.equal(rows[0].phase, 'run_delivered')
      }
    })
  }
}
