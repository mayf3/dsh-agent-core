import test from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync } from 'node:zlib'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveTrustedNativeToolPolicy } from '../../../agent-provisioning/src/trusted-native-tool-policy.js'
import { CHATGPT_SUBSCRIPTION_V1 } from '../../../agent-provisioning/src/shared-codex.js'
import { framing, route, validateStart } from '../../src/agent-session/owner-inquiry/native/packet.js'
import { providerLocation } from '../../src/agent-session/owner-inquiry/native/provider.js'
import { createTransport } from '../../src/agent-session/owner-inquiry/native/transport.js'
import { prepareInquiry } from '../../src/agent-session/owner-inquiry/native/runtime.js'

const agentId = 'agt_fixture'
const sessionId = 'owner-inquiry-' + 'a'.repeat(32)
const nativeToolPolicy = resolveTrustedNativeToolPolicy({
  agentId, version: 1, mode: 'native-allowlist', allowedCalls: [],
}, agentId)
const init = { sessionId, ...route, nativeToolPolicy }
const message = 'Synthetic packet.\n查证材料。'
const endpoint = 'https://chatgpt.com/backend-api/codex/responses'
const packet = {
  model: route.model, store: false, stream: true, instructions: framing,
  input: [{ role: 'user', content: [{ type: 'input_text', text: message }] }],
  text: { verbosity: 'low' }, include: ['reasoning.encrypted_content'],
  prompt_cache_key: sessionId, tool_choice: 'auto', parallel_tool_calls: true,
}
const post = { method: 'POST', body: JSON.stringify(packet) }

test('closed initial protocol rejects arbitrary routes, old trajectories and nonempty allows', () => {
  validateStart(init, agentId)
  for (const change of [
    { model: 'other' }, { provider: 'other' }, { sessionId: 'main' }, { path: '/fixture' },
    { nativeToolPolicy: { ...nativeToolPolicy, allowedCalls: [{ toolName: 'read' }] } },
    { nativeToolPolicy: { ...nativeToolPolicy, agentId: 'agt_other' } },
  ]) assert.throws(() => validateStart({ ...init, ...change }, agentId))
})

test('child rejects missing permission boundary and ambiguous JSON before importing any provider', () => {
  const path = fileURLToPath(new URL('../../src/agent-session/owner-inquiry/native/child.js', import.meta.url))
  const root = fileURLToPath(new URL('../../../../', import.meta.url))
  for (const args of [[], ['--permission', '--allow-fs-read=' + root]]) {
    const result = spawnSync(process.execPath, [...args, path], {
      env: {}, input: '{"message":"synthetic-1","message":"synthetic-2"}\n', encoding: 'utf8',
    })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '')
  }
})

test('approved package stamp and same-domain reference are required without opening any store', t => {
  const domain = mkdtempSync(join(tmpdir(), 'owner-native-'))
  t.after(() => rmSync(domain, { recursive: true, force: true }))
  const home = join(domain, 'homes', agentId)
  const root = join(home, 'profiles/node_modules/dsh-codex')
  mkdirSync(join(root, 'lib'), { recursive: true })
  writeFileSync(join(root, 'lib/index.js'), '')
  const { artifactSha256, sourceCommit, pluginVersion } = CHATGPT_SUBSCRIPTION_V1
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-codex', version: pluginVersion, main: 'lib/index.js' }))
  assert.throws(() => providerLocation(home))
  writeFileSync(join(root, '.agent-core-artifact-identity.json'), JSON.stringify({ version: 1, sourceCommit, artifactSha256 }))
  assert.equal(providerLocation(home).credentialFile, join(domain, 'shared-credentials/openai-codex/.openai-codex-auth.json'))
  assert.throws(() => providerLocation(home, '0'.repeat(64)))
})

test('disallowed transport, tools, changed input, retained context and redirects fail closed', async () => {
  for (const [url, request] of [
    [endpoint + '/other', post], [endpoint, { ...post, method: 'GET' }],
    ...[{ tools: [{}] }, { instructions: 'extra' }, { input: [] }, { prompt_cache_key: 'other' },
      { previous_response_id: 'old' }, { model: 'other' }, { store: true }]
      .map(change => [endpoint, { method: 'POST', body: JSON.stringify({ ...packet, ...change }) }]),
  ]) {
    let sent = 0
    const transport = createTransport(() => sent++)
    transport.arm(message, sessionId)
    await assert.rejects(transport.fetch(url, request))
    await assert.rejects(transport.fetch(endpoint, post))
    assert.equal(sent, 0)
    assert.throws(() => transport.completedCount())
  }
  const redirected = createTransport(async () => ({ ok: true, redirected: true }))
  redirected.arm(message, sessionId)
  await assert.rejects(redirected.fetch(endpoint, post))
})

test('even a concurrent provider retry or ambiguous delivery never forwards twice', async () => {
  for (const lost of [true, false]) {
    let sends = 0
    const transport = createTransport(async (url, options) => {
      sends++
      assert.equal(options.redirect, 'error')
      if (lost) throw new Error('lost')
      return { ok: true }
    })
    transport.arm(message, sessionId)
    await Promise.all([
      assert.rejects(transport.fetch(endpoint, post)),
      assert.rejects(transport.fetch(endpoint, post)),
    ])
    assert.equal(sends, 1)
    assert.throws(() => transport.completedCount())
  }
})

// Supply the exact built DSH checkout explicitly. Its only model adapter here
// is the in-process double below. No real config, credential or request path.
const harnessRoot = process.env.OWNER_INQUIRY_TEST_HARNESS_ROOT
test('two-line child uses isolated DSH, then rejects an adapter answer without wire evidence', {
  skip: !harnessRoot && 'requires explicit built DSH fixture', timeout: 10_000,
}, async t => {
  const domain = mkdtempSync(join(realpathSync(tmpdir()), 'native-isolated-'))
  t.after(() => rmSync(domain, { recursive: true, force: true }))
  const home = join(domain, 'homes', agentId)
  const pkg = join(home, 'profiles/node_modules/dsh-codex')
  mkdirSync(join(pkg, 'lib'), { recursive: true })
  const { sourceCommit, pluginVersion } = CHATGPT_SUBSCRIPTION_V1
  const artifactSha256 = '1'.repeat(64)
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    name: 'dsh-codex', version: pluginVersion, main: 'lib/index.js', type: 'module',
  }))
  writeFileSync(join(pkg, '.agent-core-artifact-identity.json'), JSON.stringify({ version: 1, sourceCommit, artifactSha256 }))
  writeFileSync(join(pkg, 'lib/index.js'), `
    export const name = 'llm-openai-codex'
    export const inject = ['llm', 'web']
    export function apply(ctx, config) {
      ctx.provide('openAICodex', { credentials: { filename: config.credentialFile } })
      ctx.web.registerSearchProvider({})
      ctx.llm.registerAdapter(['openai-codex'], {
        providerRetryPolicy() {},
        providerInfo(id) { return { id, name: id } },
        async resolveModel(provider, id) { return { provider, id, name: id } },
        async *stream() {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'unproven' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      })
    }
  `)
  const coreRoot = fileURLToPath(new URL('../../../../', import.meta.url))
  const child = spawn(process.execPath, [
    '--permission', '--allow-fs-read=' + coreRoot, '--allow-fs-read=' + harnessRoot,
    '--allow-fs-read=' + join(home, 'profiles/node_modules'),
    join(coreRoot, 'packages/production-runtime/src/agent-session/owner-inquiry/native/child.js'),
  ], { cwd: domain, env: {
    DSH_HOME: home, DSH_AGENT_ID: agentId, DSH_HARNESS_ROOT: harnessRoot,
    DSH_INQUIRY_CODEX_SHA256: artifactSha256,
  } })
  t.after(() => child.kill())
  const closed = once(child, 'close')
  const lines = []
  let errors = ''
  child.stderr.on('data', chunk => { errors += chunk })
  const reader = createInterface({ input: child.stdout })
  child.stdin.write(JSON.stringify(init) + '\n')
  for await (const line of reader) {
    lines.push(JSON.parse(line))
    if (lines.length === 1) child.stdin.end(JSON.stringify({ message }) + '\n')
  }
  const [code] = await closed
  assert.equal(errors, '')
  assert.deepEqual(lines, [{ nativeToolPolicy: { version: 1, agentId, policyDigest: nativeToolPolicy.policyDigest } }])
  assert.equal(code, 1)
})

test('isolated DSH: policy ACK, input, provider dispatch count and native event evidence', {
  skip: !harnessRoot && 'requires explicit built DSH fixture',
}, async t => {
  const prior = process.env.DSH_AGENT_ID
  process.env.DSH_AGENT_ID = agentId
  t.after(() => {
    if (prior === undefined) delete process.env.DSH_AGENT_ID
    else process.env.DSH_AGENT_ID = prior
  })
  const base = { harnessRoot, agentId, workspace: '/synthetic/workspace' }
  let mounts = 0
  await assert.rejects(prepareInquiry({
    ...init, nativeToolPolicy: { ...nativeToolPolicy, policyDigest: 'b'.repeat(64) },
  }, { ...base, mount: () => { mounts++ } }))
  assert.equal(mounts, 0)

  for (const mode of ['ok', 'extra-context', 'retry', 'tool-call', 'truncated', 'oversized', 'no-wire']) {
    await t.test(mode, async () => {
      const sends = []
      const transport = createTransport(async (url, options) => {
        sends.push([url, options.redirect])
        return { ok: true }
      })
      let calls = 0
      const inquiry = await prepareInquiry(init, { ...base, transport, mount(ctx, llm) {
        if (mode === 'extra-context') ctx.systemPrompt.section({ name: 'foreign', order: 10, text: 'synthetic context' })
        class Fixture extends llm.LlmAdapter {
          async *stream(options) {
            calls++
            assert.deepEqual(options.messages[0].content, [{ type: 'text', text: message }])
            assert.equal(options.system, framing)
            assert.equal(options.tools, undefined)
            if (mode !== 'no-wire') await transport.fetch(endpoint, { ...post, body: zstdCompressSync(post.body) })
            if (mode === 'retry') await transport.fetch(endpoint, post)
            const text = mode === 'oversized' ? '字'.repeat(22000) : 'Synthetic result'
            const content = mode === 'tool-call'
              ? [{ type: 'tool-call', id: 'synthetic', name: 'read', arguments: '{}' }]
              : [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text }]
            for (const [index, block] of content.entries()) {
              yield { type: 'block-start', index, blockType: block.type }
              yield { type: 'block-end', index, block }
            }
            const kind = mode === 'truncated' ? 'max-tokens' : mode === 'tool-call' ? 'tool-calls' : 'stop'
            yield { type: 'finish', reason: { kind } }
          }
        }
        ctx.llm.registerAdapter([route.provider], new Fixture())
      } })
      try {
        assert.deepEqual(inquiry.ack, { version: 1, agentId, policyDigest: nativeToolPolicy.policyDigest })
        if (mode === 'ok') {
          const reply = await inquiry.run(message)
          assert.equal(reply.sessionId, sessionId)
          assert.match(reply.sessionGeneration, /^trajectory_header_v1:[0-9a-f]{64}$/)
          assert.notEqual(reply.messageId, reply.replyMessageId)
          assert.equal(reply.turnId, 1)
          assert.equal(reply.completed, true)
          assert.equal(reply.inferences, 1)
          assert.equal(reply.toolCalls, 0)
          assert.equal(reply.replyBody, 'Synthetic result')
          assert.ok(!JSON.stringify(reply).includes('hidden'))
        } else await assert.rejects(inquiry.run(message))
        await assert.rejects(inquiry.run(message))
        assert.equal(calls, mode === 'extra-context' ? 0 : 1)
        assert.deepEqual(sends, ['extra-context', 'no-wire'].includes(mode) ? [] : [[endpoint, 'error']])
      } finally {
        await inquiry.dispose()
      }
    })
  }
})
