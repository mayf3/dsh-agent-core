import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { canonicalOpenAICodexCredentialFileFor, CHATGPT_SUBSCRIPTION_V1 } from '../../../../agent-provisioning/src/shared-codex.js'
import { recordModelWait } from './workflow-wait.js'

// SCA-008/009. Do not invoke plugin status or refresh. Neither opening
// the credential nor inferring a remote result from a timestamp is safe.
// A visible writer can still be finishing, so do not declare a lost login.
const missing = 'model_credential_missing'
const unknown = 'model_dependency_unverified'
const changing = 'model_refresh_in_progress'
const pending = 'model_refresh_unresolved'
const required = 'OPENAI_CODEX_REAUTH_REQUIRED'
const stat = file => lstatSync(file, { throwIfNoEntry: false, bigint: true })
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs
const owned = s => s.uid === BigInt(process.getuid())
const regular = s => s?.isFile() && s.nlink === 1n && owned(s) && (s.mode & 0o777n) === 0o600n

// Only this closed, non-secret intent document can identify the dependency
// generation. A changed inode still requires validation by its native owner.
function readIntent(filename, expected) {
  if (!regular(expected) || expected.size < 1n || expected.size > 1024n) return
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = fstatSync(fd, { bigint: true })
    if (!regular(current) || !same(current, expected) || current.size !== expected.size) return
    const data = JSON.parse(readFileSync(fd, 'utf8'))
    if (Object.keys(data).sort().join(',') === 'generationId,startedAt,state,version'
      && data.version === 1 && data.state === 'pending' && typeof data.startedAt === 'string'
      && Number.isFinite(Date.parse(data.startedAt)) && typeof data.generationId === 'string'
      && /^fs:\d+:\d+$/.test(data.generationId)) return data.generationId
  } finally { closeSync(fd) }
}

function observe(file) {
  const parent = dirname(file)
  const dir = stat(parent)
  if (!dir) return { reason: missing }
  if (!dir.isDirectory() || !owned(dir) || (dir.mode & 0o777n) !== 0o700n || realpathSync(parent) !== parent) {
    return { reason: unknown }
  }
  const store = stat(file)
  if (!store) return { reason: missing }
  if (!regular(store)) return { reason: unknown }
  const marker = file + '.refresh-intent.json'
  const lock = file + '.lock'
  if (stat(lock)) return { reason: changing }
  const intent = stat(marker)
  if (!intent) return {}
  const generationId = readIntent(marker, intent)
  if (!generationId || !same(intent, stat(marker)) || !same(store, stat(file))) return { reason: unknown }
  if (stat(lock)) return { reason: changing }
  if (generationId !== `fs:${store.dev}:${store.ino}`) return { reason: pending }
  return { reason: required, generationId }
}

// Consume the trusted turn-start resolver, never an agent-provided route.
// Mixed chains remain owned by Router. This check neither chooses a
// fallback nor attributes a past turn to today's routing configuration.
function scoped(chain, agentId, canonical) {
  if (chain?.agentId !== agentId || !Array.isArray(chain.routes) || !chain.routes.length) {
    throw new Error('no trusted model route')
  }
  let sharedOnly = true
  for (const route of chain.routes) {
    const p = route.processConfig
    if (typeof p?.provider !== 'string' || !p.provider.trim() || p.provider !== route.provider
      || typeof p.model !== 'string' || !p.model.trim() || p.model !== route.model) {
      throw new Error('inconsistent model route')
    }
    // The global passthrough may omit subscription. An explicit native
    // provider (e.g. openai) is independent, but openai-codex depends on
    // the provisioned plugin. Validate every link before deferring to Router.
    const codex = p.provider === 'openai-codex'
    const plugin = p.subscription?.plugin === CHATGPT_SUBSCRIPTION_V1.plugin
    if (codex !== plugin || (codex && p.subscription.credentialFile !== canonical)) {
      throw new Error('unverified shared model binding')
    }
    if (!codex) sharedOnly = false
  }
  return sharedOnly
}

export function createWorkflowModelCheck({ layout, resolveRouteChain, log, clock = Date.now }) {
  const canonical = canonicalOpenAICodexCredentialFileFor(layout.root)
  return ({ intent, agentId }) => {
    let observation
    try {
      observation = scoped(resolveRouteChain(agentId), agentId, canonical) ? observe(canonical) : {}
    } catch { observation = { reason: unknown } }
    return recordModelWait({ layout, intent, observation, now: clock(), log })
  }
}
