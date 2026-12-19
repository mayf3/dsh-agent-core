import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { resolveTrustedNativeToolPolicy } from '../../../agent-provisioning/src/trusted-native-tool-policy.js'
import {
  CANONICAL_DEFAULT_MODEL_ROUTE, CHATGPT_SUBSCRIPTION_V1, canonicalOpenAICodexCredentialFileFor,
} from '../../../agent-provisioning/src/shared-codex.js'

const core = fileURLToPath(new URL('../../../../', import.meta.url))
const harness = process.env.OWNER_INQUIRY_TEST_HARNESS_ROOT
const source = process.env.OWNER_INQUIRY_TEST_CODEX_ROOT
const agentId = 'agt_fixture'

// Compile the pinned, tracked provider entrypoint into a temporary profile.
// No checkout, package installation, user plugin, live config or real identity.
function compileProvider(home) {
  const { sourceCommit } = CHATGPT_SUBSCRIPTION_V1
  const modules = join(home, 'profiles/node_modules')
  const pkg = join(modules, 'dsh-codex')
  const peers = join(harness, 'node_modules/.pnpm/node_modules')
  mkdirSync(pkg, { recursive: true })
  const archive = execFileSync('git', [
    '-C', source, 'archive', sourceCommit, 'src', 'package.json',
  ], { maxBuffer: 8 * 1024 * 1024 })
  execFileSync('tar', ['-xf', '-', '-C', pkg], { input: archive })
  // No ordinary profile peer links. Only the dedicated DSH can supply them.
  execFileSync(join(peers, 'esbuild/bin/esbuild'), [
    'src/index.ts', '--bundle', '--packages=external', '--platform=node',
    '--target=es2024', '--format=esm', '--outfile=lib/index.js', '--log-level=error',
  ], { cwd: pkg })
  const artifactSha256 = createHash('sha256').update(readFileSync(join(pkg, 'lib/index.js'))).digest('hex')
  writeFileSync(join(pkg, '.agent-core-artifact-identity.json'),
    JSON.stringify({ version: 1, sourceCommit, artifactSha256 }))
  return artifactSha256
}

// Completely inert offline markers. The SDK requires a nonempty account id
// before it will serialize a request. Neither signature nor account is valid.
function fixtureIdentity(root) {
  const file = canonicalOpenAICodexCredentialFileFor(root)
  mkdirSync(join(root, 'shared-credentials/openai-codex'), { recursive: true, mode: 0o700 })
  const accountId = 'synthetic-offline-only'
  const claim = { 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }
  const access = 'synthetic.' + Buffer.from(JSON.stringify(claim)).toString('base64') + '.invalid'
  writeFileSync(file, JSON.stringify({
    version: 1, credential: { type: 'oauth', accountId, access, refresh: 'invalid', expires: Date.now() + 3600000 },
  }), { mode: 0o600 })
  return file
}

function offlineEntry(root) {
  const path = join(root, 'offline.mjs')
  const entry = new URL('../../src/agent-session/owner-inquiry/native/child.js', import.meta.url)
  writeFileSync(path, `
    if (process.permission.has('net') || process.permission.has('fs.write')) process.exit(2)
    let calls = 0
    globalThis.fetch = async (_endpoint, options) => {
      if (++calls !== 1 || options.redirect !== 'error') process.exit(3)
      const item = { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'synthetic-result', annotations: [] }] }
      const frames = [
        { type: 'response.created', response: { id: 'response-fixture' } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
        { type: 'response.output_text.delta', output_index: 0, delta: 'synthetic-result' },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'response-fixture', status: 'completed', output: [item],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ]
      return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\\n\\n').join(''), {
        status: 200, headers: { 'Content-Type': 'text/event-stream' },
      })
    }
    process.once('beforeExit', () => { if (calls !== 1) process.exitCode = 4 })
    await import(${JSON.stringify(entry.href)})
  `)
  return path
}

test('offline DSH and pinned Codex adapter: one approved wire request, native terminal proof', {
  skip: (!harness || !source || process.version !== 'v25.6.1') && 'requires pinned Node and both explicit source fixtures',
  timeout: 30000,
}, async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'native-wire-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'homes', agentId)
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'AGENTS.md'), 'Forbidden context marker')
  const entry = offlineEntry(root)
  const artifact = compileProvider(home)
  const file = fixtureIdentity(root)
  const roots = [entry, harness, join(core, 'packages/production-runtime'), join(core, 'packages/agent-provisioning'),
    join(core, 'package.json'), join(home, 'profiles/node_modules'), file, file + '.refresh-intent.json', file + '.lock']
  const child = spawn(process.execPath, ['--permission', ...roots.map(p => '--allow-fs-read=' + p), entry], {
    cwd: workspace, timeout: 15000, env: {
      DSH_AGENT_ID: agentId, DSH_HOME: home, DSH_HARNESS_ROOT: harness, DSH_INQUIRY_CODEX_SHA256: artifact,
    },
  })
  t.after(() => child.kill())
  const close = once(child, 'close')
  const lines = []
  const nativeToolPolicy = resolveTrustedNativeToolPolicy({
    agentId, version: 1, mode: 'native-allowlist', allowedCalls: [],
  }, agentId)
  const sessionId = 'owner-inquiry-' + 'a'.repeat(32)
  child.stdin.write(JSON.stringify({ nativeToolPolicy, ...CANONICAL_DEFAULT_MODEL_ROUTE, sessionId }) + '\n')
  for await (const line of createInterface({ input: child.stdout })) {
    lines.push(JSON.parse(line))
    if (lines.length === 1) {
      assert.deepEqual(lines[0], { nativeToolPolicy: { agentId, version: 1, policyDigest: nativeToolPolicy.policyDigest } })
      child.stdin.end(JSON.stringify({ message: 'Synthetic evidence packet.\n资料确认。' }) + '\n')
    }
  }
  assert.deepEqual(await close, [0, null])
  assert.equal(lines.length, 2)
  const { sessionGeneration, messageId, replyMessageId, ...result } = lines[1]
  assert.match(sessionGeneration, /^trajectory_header_v1:[0-9a-f]{64}$/)
  assert.ok(messageId && replyMessageId && messageId !== replyMessageId)
  assert.deepEqual(result, {
    sessionId, turnId: 1, completed: true, inferences: 1, toolCalls: 0, replyBody: 'synthetic-result',
  })
})
