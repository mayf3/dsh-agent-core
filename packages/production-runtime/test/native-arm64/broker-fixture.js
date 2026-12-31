// The real admission module runs relative to a disposable paired installation.
// Only the package layout, tools and registry are test doubles.
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'

const gate = 'packages/production-runtime/src/native-arm64/broker-admission.js'
const operations = { workflow_instance_detail: 'read', workflow_submission_history: 'list',
  workflow_assistance_read: 'detail', workflow_assistance_request: 'open', workflow_execute: 'transition',
  workflow_current_task_input: 'read', workflow_registered_original: 'read' }
export function fixture(t, { stale = false, key = 'operation', adjust = rows => rows } = {}) {
  const rows = Object.entries(operations).map(([id, name]) => ({ id, toolName: id, operations: [{ name }],
    requiredScopes: [name === 'transition' || name === 'open' ? 'workflow.execute' : 'workflow.read'],
    ...id === 'workflow_registered_original' ? { local: { resource: 'svc-workflow' } } : {} }))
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
    'export const DEFAULT_MANIFESTS=' + JSON.stringify(adjust(rows)))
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
  return { gateUrl: pathToFileURL(join(root, gate)).href, root, harness, modules, patch, probe, old, write, link }
}
