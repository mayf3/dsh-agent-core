import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { verifyLoaderPaths } from '../../src/native-arm64/broker-admission.js'

const gate = 'packages/production-runtime/src/native-arm64/broker-admission.js'
const names = ['workflow_instance_detail', 'workflow_submission_history', 'workflow_assistance_read',
  'workflow_assistance_request', 'workflow_execute']
function fixture(t, { stale = false, key = 'operation' } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'native-binding-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'release')
  const harness = join(dir, 'loader/harness')
  const modules = join(harness, 'vendor/loader/node_modules')
  const write = (file, text) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const link = (file, target) => {
    mkdirSync(dirname(file), { recursive: true })
    symlinkSync(target, file)
  }
  write(join(root, 'package.json'), '{"type":"module"}')
  write(join(root, gate), readFileSync(new URL('../../src/native-arm64/broker-admission.js', import.meta.url)))
  const patch = join(root, 'bundle-broker/cordis.patch.yml')
  write(patch, "  name: '@agent-core/broker'\n")
  write(join(root, 'bundle-broker/package.json'), JSON.stringify({ name: '@agent-core/bundle-broker',
    exports: { './cordis.patch.yml': './cordis.patch.yml' } }))
  write(join(root, 'packages/broker/package.json'), JSON.stringify({ name: '@agent-core/broker', type: 'module',
    exports: { '.': './src/index.js', './registry': './src/registry.js' } }))
  write(join(root, 'packages/broker/src/index.js'),
    'export const DEFAULT_MANIFESTS=' + JSON.stringify(names.map(id => ({ id, toolName: id }))))
  write(join(root, 'packages/broker/src/registry.js'),
    'export function registerCapability({manifest}, sink, define) {' +
    'sink.register(define({name:manifest.id,nativePolicyDiscriminators:' + JSON.stringify([key]) + '}))}')
  write(join(root, 'node_modules/@deepseek-ai/dsh-tools/package.json'), '{"type":"module","main":"index.js"}')
  write(join(root, 'node_modules/@deepseek-ai/dsh-tools/index.js'), 'export const defineTool=tool=>tool')
  const old = join(dir, 'release-old/packages/broker')
  write(join(old, 'src/index.js'), 'throw Error("must never load stale code")')
  for (const [name, target] of [['broker', 'packages/broker'], ['bundle-broker', 'bundle-broker']]) {
    link(join(root, 'node_modules/@agent-core', name), join(root, target))
    link(join(modules, '@agent-core', name), stale && name === 'broker' ? old : join(root, target))
  }
  const probe = async () => (await import(pathToFileURL(join(root, gate)).href)).assertNativeBroker(harness)
  return { root, harness, modules, patch, probe, old, write, link }
}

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
