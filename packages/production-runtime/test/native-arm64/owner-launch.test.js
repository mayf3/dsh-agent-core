import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fixture } from './broker-fixture.js'
import { installOrdinaryOwnerFollowup } from '../../src/workflow/owner-round/installation.js'

const script = new URL('../../../../scripts/production-runtime.mjs', import.meta.url)
const registry = new URL('../../src/workflow/owner-round/launch.js', import.meta.url)
const service = { servicePrincipalType: 'service', servicePrincipalId: randomUUID(), serviceClientId: 'test' }
const binding = { bindingId: 'owner', ownerPrincipalId: randomUUID(), agentId: 'agt_owner',
  enabled: true, capabilities: ['workflow.read', 'workflow.execute'] }
const paired = {
  WORKFLOW_OWNER_FOLLOWUP_ENABLED: 'true',
  WORKFLOW_OWNER_FOLLOWUP_SERVICE_PRINCIPAL_ID: service.servicePrincipalId,
  WORKFLOW_OWNER_FOLLOWUP_SERVICE_CLIENT_ID: service.serviceClientId,
}

test('launcher consumes exactly one trusted registration before entry, never a name or flag', t => {
  // Resolve the identical gate inside a paired fixture, then replace only
  // final process boot. The native guard and registration run in the child.
  const { gateUrl, harness } = fixture(t)
  const gate = new URL('../../src/native-arm64/broker-admission.js', import.meta.url).href
  const entry = new URL('../../src/entry.js', import.meta.url).href
  const run = (register, env) => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict'
      import { registerHooks } from 'node:module'
      import { registerOwnerFollowupInstallation as register } from '${registry}'
      const host = {service:${JSON.stringify(service)}, channels:[{binding:${JSON.stringify(binding)}}]}
      if (${register}) {
        register(host)
        assert.throws(() => register(host))
      }
      registerHooks({resolve(id, context, next) {
        const resolved = next(id, context)
        return resolved.url === '${gate}' ? { ...resolved, url: ${JSON.stringify(gateUrl)} } : resolved
      }, load(url, context, next) {
        if (url !== '${entry}') return next(url, context)
        return {format:'module', shortCircuit:true, source:
          'export function runProductionRuntime(a,b,opts){process.stdout.write(opts.ownerFollowupInstallation?"on":"off")}'}
      }})
      await import('${script}')
      process.on('beforeExit', () => assert.throws(() => register(host)))
    `, '--', fileURLToPath(script), '--owner-installation', 'ignored'], {
      timeout: 5000, encoding: 'utf8', env: { ...paired, DSH_HARNESS_ROOT: harness,
        WORKFLOW_OWNER_CHANNELS: JSON.stringify([binding]), ...env },
    })
    assert.equal(child.status, 0, child.stderr)
    return child.stdout
  }
  assert.equal(run(false, {}), 'off')
  assert.equal(run(true, { WORKFLOW_OWNER_FOLLOWUP_ENABLED: 'false' }), 'off')
  assert.equal(run(true, { WORKFLOW_OWNER_FOLLOWUP_ENABLED: undefined }), 'off')
  assert.equal(run(true, { WORKFLOW_SERVICE_CLIENT_ID: 'different' }), 'off')
  assert.equal(run(true, { WORKFLOW_OWNER_FOLLOWUP_SERVICE_PRINCIPAL_ID: '' }), 'off')
  assert.equal(run(true, {}), 'on')
})

test('live registration preserves revocation and separate original and verifier sources', async t => {
  for (const [key, value] of Object.entries({ ...paired, WORKFLOW_SERVICE_CLIENT_ID: service.serviceClientId,
    WORKFLOW_SERVICE_PRINCIPAL_ID: service.servicePrincipalId })) {
    const old = process.env[key]
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
    process.env[key] = value
  }
  const consume = async channels => {
    const api = await import(registry.href + '?' + randomUUID())
    const host = { service, channels }
    api.registerOwnerFollowupInstallation(host)
    const selected = api.takeOwnerFollowupInstallation()
    assert.throws(() => api.takeOwnerFollowupInstallation())
    if (selected) assert.equal(selected, host)
    return selected
  }
  const channel = { binding: structuredClone(binding),
    verifier: { verifierId: 'checker', source: 'independent', authorizedRole: 'retest' },
    ready: () => true, nextSuggestion: () => ({ kind: 'stop' }),
    trustedOriginalExecution() {}, obtainReceipt() {}, reconcile() {} }
  const broker = { execute: () => assert.fail('must not issue a call') }
  const { bindingId, ...aliasOnly } = binding
  for (const channels of [[], [channel, channel], [{ binding: { ...aliasOnly, channelId: bindingId } }], [{ binding: { ...binding, enabled: false } }],
    [{ binding: { ...binding, capabilities: ['workflow.read'] } }]]) {
    assert.equal(await consume(channels), undefined)
  }
  const absent = await consume([{ ...channel, obtainReceipt: undefined }])
  assert.throws(() => installOrdinaryOwnerFollowup(absent, broker), /incomplete Owner/)
  const same = await consume([{ ...channel, obtainReceipt: channel.trustedOriginalExecution }])
  assert.throws(() => installOrdinaryOwnerFollowup(same, broker), /independent Owner/)
  const { consumers } = installOrdinaryOwnerFollowup(await consume([channel]), broker)
  assert.equal(consumers[0].authorized(), true)
  channel.binding.enabled = false
  assert.equal(consumers[0].authorized(), false)
})
