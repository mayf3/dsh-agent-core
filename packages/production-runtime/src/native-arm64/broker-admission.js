// CTR-RP-001/002. Check the launcher's immutable installation, never an
// agent profile, prompt, working directory or caller-supplied package path.
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const application = fileURLToPath(new URL('../../../../', import.meta.url))
const reject = (why, path) => {
  throw Object.assign(new Error('NATIVE_BROKER_REJECTED: ' + why + ' path=' + path), { code: 'NATIVE_BROKER_REJECTED' })
}
function actual(path) {
  try { return realpathSync.native(path) }
  catch { reject('missing installation', path) }
}
function inside(root, path) {
  const found = actual(path)
  const suffix = relative(root, found)
  if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith('..' + sep)) reject('outside release', found)
  return found
}
function exact(path, expected) {
  const found = actual(path)
  if (found !== expected) reject('unexpected target for ' + path, found)
  return found
}

// Use the app's inventory; counting symlinks alone misses swapped packages.
// DSH vendors its own SDK and the development executor has no production profile.
export function verifyLoaderPaths(harnessRoot, root = application) {
  if (!isAbsolute(harnessRoot ?? '')) reject('absolute harness root required', harnessRoot)
  const app = actual(root)
  const harness = actual(harnessRoot)
  const loader = inside(harness, join(harness, 'vendor/loader'))
  const modules = inside(harness, join(loader, 'node_modules'))
  const installed = inside(app, join(app, 'node_modules'))
  let scoped = 0, flat = 0
  function compare(name) {
    const pinned = inside(app, join(installed, name))
    exact(join(modules, name), pinned)
    if (name.startsWith('@')) scoped++
    else flat++
  }
  for (const name of readdirSync(installed)) {
    if (name.startsWith('.') || name === '@deepseek-ai') continue
    if (!name.startsWith('@')) { compare(name); continue }
    for (const child of readdirSync(inside(app, join(installed, name)))) {
      const id = name + '/' + child
      if (id !== '@agent-core/development-execution') compare(id)
    }
  }
  // A retired or stray Core binding cannot be grandfathered by omission.
  const core = inside(harness, join(modules, '@agent-core'))
  for (const name of readdirSync(core)) {
    if (name === 'bundle-integration') {
      exact(join(core, name), join(harness, '.bound', name))
      scoped++
    } else {
      exact(join(core, name), inside(app, join(installed, '@agent-core', name)))
    }
  }
  const fromLoader = createRequire(join(loader, 'index.js'))
  function locate(id, path) {
    let file
    try { file = fromLoader.resolve(id) }
    catch { reject('unresolved ' + id, join(modules, id)) }
    return exact(file, join(app, path))
  }
  const patch = locate('@agent-core/bundle-broker/cordis.patch.yml', 'bundle-broker/cordis.patch.yml')
  const entry = locate('@agent-core/broker', 'packages/broker/src/index.js')
  const registry = locate('@agent-core/broker/registry', 'packages/broker/src/registry.js')
  let tools
  try { tools = createRequire(entry).resolve('@deepseek-ai/dsh-tools') }
  catch { reject('unresolved tool schema', entry) }
  tools = inside(app, tools)
  const names = readFileSync(patch, 'utf8').split('\n').filter(line => /^\s+name:/.test(line))
  if (names.length !== 1 || !/^\s+name:\s+['"]?@agent-core\/broker['"]?\s*$/.test(names[0])) {
    reject('broker patch mismatch', patch)
  }
  return { scoped, flat, patch, entry, registry, tools }
}

export async function assertNativeBroker(harnessRoot = process.env.DSH_HARNESS_ROOT) {
  const paths = verifyLoaderPaths(harnessRoot)
  const load = path => import(pathToFileURL(path).href)
  const [{ DEFAULT_MANIFESTS }, { registerCapability }, { defineTool }] =
    await Promise.all([load(paths.entry), load(paths.registry), load(paths.tools)])
  const required = { workflow_instance_detail: 'read', workflow_submission_history: 'list',
    workflow_assistance_read: 'detail', workflow_assistance_request: 'open', workflow_execute: 'transition',
    workflow_current_task_input: 'read', workflow_registered_original: 'read' }
  for (const [name, operation] of Object.entries(required)) {
    try {
      const matches = DEFAULT_MANIFESTS.filter(m => m.toolName === name || m.id === name)
      const [m] = matches
      const write = operation === 'open' || operation === 'transition'
      if (matches.length !== 1 || m.id !== name || m.toolName !== name || m.infrastructure
        || typeof defineTool !== 'function' || !Array.isArray(m.operations)
        || m.operations.filter(op => op.name === operation).length !== 1
        || !Array.isArray(m.requiredScopes) || m.requiredScopes.length !== 1
        || m.requiredScopes[0] !== (write ? 'workflow.execute' : 'workflow.read')) throw new Error()
      if (name === 'workflow_registered_original' &&
        (m.operations.length !== 1 || m.local?.resource !== 'svc-workflow' || m.operations[0].http)) throw new Error()
      let registered
      registerCapability({ manifest: matches[0], handlers: {} }, {
        register(tool) { registered = tool },
      }, defineTool)
      const keys = registered?.nativePolicyDiscriminators
      if (registered?.name !== name || !Array.isArray(keys) || keys.length !== 1 || keys[0] !== 'operation') {
        throw new Error()
      }
    } catch { reject('invalid nativePolicyDiscriminators for ' + name, paths.registry) }
  }
  return Object.freeze(paths)
}
