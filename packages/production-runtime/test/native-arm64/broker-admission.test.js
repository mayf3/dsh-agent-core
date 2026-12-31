import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { fixture } from './broker-fixture.js'
import { verifyLoaderPaths } from '../../src/native-arm64/broker-admission.js'

test('paired loader requires actual registered selectors for each restricted operation', async t => {
  const f = fixture(t)
  const result = await f.probe()
  assert.equal(result.scoped, 2)
  assert.equal(result.registry, join(f.root, 'packages/broker/src/registry.js'))
})
test('a same-prefix stale app is rejected before importing it and prints its resolved path', async t => {
  const f = fixture(t, { stale: true })
  await assert.rejects(f.probe(), e => e.code === 'NATIVE_BROKER_REJECTED' && e.message.includes(f.old))
})
test('registration with a different discriminator fails even with the expected patch and paths', async t => {
  const f = fixture(t, { key: 'op' })
  await assert.rejects(f.probe(), /invalid nativePolicyDiscriminators.*registry.js/)
})
test('missing and misdirected flat packages and swapped scoped dependencies fail', t => {
  const f = fixture(t)
  const check = () => verifyLoaderPaths(f.harness, f.root)
  f.write(join(f.root, 'node_modules/flat/package.json'), '{}')
  assert.throws(check, /missing installation/)
  f.link(join(f.modules, 'flat'), f.old)
  assert.throws(check, /unexpected target/)
  const g = fixture(t)
  g.write(join(g.root, 'node_modules/@vendor/lib/package.json'), '{}')
  g.link(join(g.modules, '@vendor/lib'), join(g.root, 'packages/broker'))
  assert.throws(() => verifyLoaderPaths(g.harness, g.root), /unexpected target/)
})
test('changed bundle target fails without importing the replacement', async t => {
  const f = fixture(t)
  f.write(f.patch, "  name: '@other/broker'\n")
  await assert.rejects(f.probe(), /broker patch mismatch/)
})
test('real launcher rejects missing bindings before initializing production state', t => {
  const f = fixture(t)
  const state = join(f.root, 'state')
  const script = new URL('../../../../scripts/production-runtime.mjs', import.meta.url)
  for (const enabled of [true, false]) {
    const result = spawnSync(process.execPath, [script.pathname, '--root', state,
      ...enabled ? [] : ['--owner-inquiry-harness', f.harness]], {
      env: { HOME: f.root, WORKFLOW_OWNER_FOLLOWUP_ENABLED: String(enabled) }, encoding: 'utf8', timeout: 5000,
    })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /NATIVE_BROKER_REJECTED/)
    assert.equal(existsSync(state), false)
  }
})

test('admission rejects an incomplete or widened assigned reader inventory', async t => {
  for (const adjust of [
    rows => rows.slice(0, -1),
    rows => rows.filter(m => m.id !== 'workflow_current_task_input'),
    rows => [...rows, rows.at(-1)],
    rows => [...rows, { ...rows.at(-1), id: 'shadow' }],
    rows => [...rows, { ...rows.at(-1), toolName: 'shadow' }],
    ...[{ requiredScopes: [] }, { requiredScopes: ['workflow.execute'] }, { local: false },
      { operations: [{ name: 'read' }, { name: 'send' }] },
      { operations: [{ name: 'read', http: {} }] }, { operations: [{ name: 'write' }] }]
      .map(overrides => rows => [...rows.slice(0, -1), { ...rows.at(-1), ...overrides }]),
  ]) await assert.rejects(fixture(t, { adjust }).probe(), /invalid nativePolicyDiscriminators/)
})
