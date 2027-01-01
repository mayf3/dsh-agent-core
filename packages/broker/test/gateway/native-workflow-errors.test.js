import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as Broker from '../../src/index.js'
import { workflowExecuteManifest } from '../../src/capabilities/workflow/execute.js'

const root = process.env.NGC_HARNESS_ROOT
const load = path => import(pathToFileURL(join(root, path, 'lib/index.js')).href)
const [{ Context } = {}, Tools, System] = root ? await Promise.all([
  load('vendor/cordis'), load('packages/core/tools'), load('packages/core/system-prompt'),
]) : []
const options = { skip: !root, timeout: 10000 }
const create = { operation: 'create_instance', domainId: '11111111-1111-4111-8111-111111111111',
  definitionVersionId: '22222222-2222-4222-8222-222222222222',
  contextPayload: { topic: 'private business text' }, metadata: null }
async function setup(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(System.default)
  await ctx.plugin(Tools.default)
  const f = { ctx, writes: [], reply: { ok: true, result: { workflowInstanceId: 'created' } } }
  ctx.provide('agentRpc', { request: async (...args) => {
    f.writes.push(args.at(-1))
    return { ok: true, result: structuredClone(f.reply) }
  } })
  await ctx.plugin(Broker, { mode: 'child', manifests: [workflowExecuteManifest], authoringFileEntry: false })
  f.call = () => ctx.tools.execute({ name: 'workflow_execute', callId: 'sample',
    arguments: create, signal: new AbortController().signal, agent: { session: { header: { id: 'test' }, events: [] } } })
  return f
}

test('a successful create still reaches the native caller exactly once', options, async t => {
  const f = await setup(t)
  const result = await f.call()
  assert.equal(result.isError, false)
  assert.deepEqual(result.value, f.reply)
  assert.equal(f.writes.length, 1)
})
for (const [code, status] of [['definition_version_not_found', 404], ['submission_validation_failed', 422], ['idempotency_conflict', 409],
  ['transport_failure', undefined]]) {
  test('native execute surfaces ' + code + ' with no argument echo or automatic retry', options, async t => {
    const f = await setup(t)
    f.reply = { ok: false, error: { code, ...(status ? { status } : {}),
      requestId: 'req-77', detail: 'rejected token=private_secret' } }
    const result = await f.call()
    assert.equal(result.isError, true)
    assert.match(result.error.message, new RegExp(code))
    if (status) assert.match(result.error.message, new RegExp('status=' + status))
    assert.match(result.error.message, /request_id=req-77/)
    assert.doesNotMatch(JSON.stringify(result), /private_secret|private business text/)
    assert.equal(f.writes.length, 1)
  })
}


test('a native policy block retains precedence and message', options, async t => {
  const f = await setup(t)
  f.reply = { ok: false, error: { code: 'submission_validation_failed', status: 422 } }
  f.ctx.on('tools/post-execute', async () => ({ kind: 'block', feedback: [{ type: 'text', text: 'denied by policy' }] }))
  const result = await f.call()
  assert.equal(result.error.message, 'denied by policy')
  assert.equal(f.writes.length, 1)
})
