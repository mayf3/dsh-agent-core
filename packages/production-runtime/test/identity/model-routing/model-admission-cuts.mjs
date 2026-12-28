import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalOpenAICodexCredentialFileFor } from '../../../../agent-provisioning/src/shared-codex.js'
import { canonicalDefaultGlobalRoute, validateCapturedModelOverrides } from '../../../src/identity/model-routing/validator.js'
import { mountWorkflowExecutionRuntime } from '../../../src/workflow-execution-runtime.js'
import { AGENT, OWNER, detail, intent } from '../../../../workflow-execution/test/observation-cas/fixture.js'

export function domain() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'model-availability-')))
  const layout = { root, controlDir: join(root, 'control'), workflowExecutionDir: join(root, 'workflow-execution') }
  const file = canonicalOpenAICodexCredentialFileFor(root)
  const marker = file + '.refresh-intent.json'
  const lock = file + '.lock'
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  mkdirSync(layout.controlDir, { recursive: true, mode: 0o700 })
  // Deliberately not an auth document. A veto must never open this file.
  writeFileSync(file, 'non-credential fixture', { mode: 0o600 })
  const present = () => {
    const s = lstatSync(file, { bigint: true })
    return `fs:${s.dev}:${s.ino}`
  }
  function hold(generationId = present()) {
    const metadata = { version: 1, state: 'pending', generationId, startedAt: '2025-01-01T00:00:00.000Z' }
    writeFileSync(marker, JSON.stringify(metadata), { mode: 0o600 })
  }
  const options = { deploymentRoot: root }
  const routes = validateCapturedModelOverrides({ file: 'synthetic', filePresent: false }, [AGENT], options)
  const primary = canonicalDefaultGlobalRoute(options)
  return { root, layout, file, marker, lock, hold, present,
    route: (id, shared = true) => routes.resolveChain(id, shared ? primary : { provider: 'other', model: 'synthetic' }),
    reset: () => rmSync(marker, { force: true }), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

export function mount(d, opts = {}) {
  const sent = [], warnings = [], errors = []
  const services = {
    agentPrincipalResolutionAccess: { handlers: { agent_resolve_principal: {
      async resolve({ principalId }) {
        return { ok: true, result: { agentId: principalId === OWNER ? AGENT : 'agt_independent' } }
      },
    } } },
    brokerGateway: { async execute({ capabilityId, args }) {
      if (capabilityId === 'workflow_dispatch_intents') {
        const items = (opts.items ?? [intent()]).map(row => ({ ...row, readinessStatus: 'READY' }))
        return { ok: true, result: { items } }
      }
      if (capabilityId === 'workflow_owner_obligation') {
        return { ok: false, error: { code: 'owner_obligation_not_managed' } }
      }
      if (capabilityId === 'workflow_instance_detail') {
        if (opts.canonical === false) return { ok: false, error: { code: 'unavailable' } }
        const row = opts.items?.find(x => x.workflowInstanceId === args.workflowInstanceId) ?? intent()
        const { body } = detail(7)
        body.detail.instance.workflow_instance_id = row.workflowInstanceId
        body.detail.current_node_visit_id = row.nodeVisitId
        Object.assign(body.detail.current_visit, { node_visit_id: row.nodeVisitId, workflow_instance_id: row.workflowInstanceId,
          assignee_principal_id: row.ownerPrincipalId })
        return { ok: true, result: body }
      }
      errors.push(capabilityId)
      throw new Error('unexpected business operation')
    } },
  }
  const runtime = mountWorkflowExecutionRuntime({
    ctx: { get: k => services[k] }, layout: d.layout, resolveRouteChain: opts.resolve ?? d.route,
    config: { pollerAgentId: 'agt_poller', pollGovernEnabled: false, sessionMode: 'main' },
    log: { log() {}, warn(x) { warnings.push(x) }, error(x) { errors.push(x) } },
    router: {
      async deliver(request) {
        sent.push(request)
        return { sessionId: 'main', messageId: 'synthetic', reconciliationHandle: 'turn:' + request.requestId }
      },
      getTurnReconciliation: () => ({ state: 'pending' }),
      resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    },
  })
  const events = () => existsSync(runtime.ledger.eventsFile)
    ? readFileSync(runtime.ledger.eventsFile, 'utf8').trim().split('\n').map(JSON.parse) : []
  return { runtime, sent, warnings, errors, events }
}

// Drive all 16 cuts through the production mount. Only the service peers,
// Router transport and the availability of the synthetic dependency vary.
export async function* nativeCuts() {
  for (let mask = 0; mask < 16; mask++) {
    const cut = [1, 2, 4, 8].map(bit => Boolean(mask & bit))
    const d = domain()
    let probes = 0
    const h = mount(d, {
      canonical: cut[0],
      resolve: id => {
        if (cut[++probes]) d.reset()
        else d.hold()
        return d.route(id)
      },
    })
    try {
      const result = await h.runtime.engine.pollOnce()
      assert.equal(result.ok, true)
      assert.deepEqual(h.errors, [])
      assert.ok(probes >= 1)
      const events = h.events()
      const count = kind => events.filter(e => e.kind === kind).length
      assert.equal(h.sent.length, count('run_delivered'))
      yield { cut, plans: count('attempt_planned'), started: count('delivery_started'),
        sends: h.sent.length, action: result.admissions[0]?.action }
    } finally { await h.runtime.stop(); d.cleanup() }
  }
}

if (import.meta.main) {
  for await (const sample of nativeCuts()) console.log(JSON.stringify(sample))
}
