import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const paired = '69f2b1903418ddd4466b076a28d3f70a1070bd7e'
const base = '514ab7b0029141b88c807704764d0d3e1eea1da4'

// One process per installation. Only the launch coordinate and a temporary
// test root are inherited. No agents, network or credential store are used.
function check(t, selected, program) {
  const root = mkdtempSync(join(tmpdir(), 'route-pin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { HOME: root, TMPDIR: root }
  if (selected !== undefined) env.AGENT_CORE_SESSION_HARNESS_SHA = selected
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { writeFileSync } from 'node:fs'
    import { canonicalDefaultGlobalRoute, loadAgentModelOverrides } from './validator.js'
    import { verifySessionHarness, subscriptionHarnessCommit } from './session-harness.js'
    import { CHATGPT_SUBSCRIPTION_V1 as first, GPT6_LUNA_ROUTE_V1 as second,
      CANONICAL_OPENAI_CODEX_CREDENTIAL_FILE as credentialFile } from '../../../../agent-provisioning/src/shared-codex.js'
    const paired = '${paired}', base = '${base}'
    const identity = { version: first.dshVersion, commit: paired }
    ${program}
  `], { env, cwd: fileURLToPath(new URL('../../../src/identity/model-routing/', import.meta.url)), encoding: 'utf8', timeout: 10000 })
  assert.equal(res.status, 0, res.stderr || res.error?.message)
}

test('unselected installation retains the original frozen routes', t => {
  check(t, undefined, `
    process.env.AGENT_CORE_SESSION_HARNESS_SHA = paired
    assert.equal(canonicalDefaultGlobalRoute().subscription.dshCommit, base)
    assert.equal(subscriptionHarnessCommit(second), base)
  `)
})

test('exact pair covers default and both explicit variants while preserving plugin pins', t => {
  check(t, paired, `
    delete process.env.AGENT_CORE_SESSION_HARNESS_SHA
    assert.equal(canonicalDefaultGlobalRoute().subscription.dshCommit, paired)
    assert.equal(verifySessionHarness(identity), identity)
    const target = first.targetAgentId
    const file = process.env.HOME + '/routes.json'
    for (const tuple of [first, second]) {
      const model = tuple === first ? canonicalDefaultGlobalRoute().model : second.model
      const route = { routeKind: 'subscription', provider: 'openai-codex', model, plugin: tuple.plugin,
        pluginVersion: tuple.pluginVersion, credentialFile,
        credentialReadiness: tuple === first ? 'luna-oauth-home' : 'owner-reauth-pending' }
      writeFileSync(file, JSON.stringify({ version: 3, routeCatalog: { slot: route },
        overrides: { [target]: { model: { primary: 'slot', fallbacks: [] } } } }))
      const loaded = loadAgentModelOverrides(file, [target])
      const { subscription } = loaded.resolveChain(target, canonicalDefaultGlobalRoute()).routes[0].processConfig
      assert.equal(subscription.dshCommit, paired)
      assert.equal(tuple.dshCommit, base)
      for (const property of ['plugin', 'pluginVersion', 'sourceCommit', 'artifactSha256', 'dshVersion']) {
        assert.equal(subscription[property], tuple[property])
      }
    }
    assert.throws(() => verifySessionHarness({ ...identity, commit: base }), { code: 'dsh_commit_mismatch' })
    assert.throws(() => verifySessionHarness({ ...identity, version: 'other' }), { code: 'dsh_version_mismatch' })
    assert.throws(() => subscriptionHarnessCommit({ ...second, dshCommit: paired }), { code: 'dsh_commit_mismatch' })
  `)
})

test('unrecognized or empty installation values cannot select a revision', t => {
  for (const invalid of ['', base, '20906f5fd51aded0226178dc6f1e3089ae78ad87', 'a'.repeat(40)]) {
    check(t, invalid, `
      assert.throws(() => canonicalDefaultGlobalRoute(), { code: 'dsh_commit_mismatch' })
      assert.throws(() => verifySessionHarness(identity), { code: 'dsh_commit_mismatch' })
    `)
  }
})
