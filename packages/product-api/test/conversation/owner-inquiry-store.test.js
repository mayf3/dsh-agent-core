import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { setup } from './owner-inquiry-setup.js'
import { sha256 } from '../../src/owner-inquiry/protocol.js'
import { initializeOwnerInquiryStore } from '../../src/owner-inquiry/runtime.js'

test('two independent services, lost send response, restart and changed grant never replay', async t => {
  const f = setup(t)
  const payload = await f.payload()
  const send = () => f.restart().invoke('send', payload, f.basic)
  const responses = await Promise.all([send(), send()])
  assert.deepEqual(responses.map(x => x.status).sort(), [200, 409])
  const original = responses.find(x => x.status === 200).body
  const recovery = await f.restart().invoke('result', { request_id: f.config.request_id }, f.basic)
  assert.deepEqual(recovery.body, original)
  assert.equal(original.reply_to, original.message_id)
  assert.equal(original.native_turn_id, 0)
  assert.equal(original.reply_message_id_namespace, 'request_owned_native_turn_v1')
  assert.equal(original.business_goal_status, 'unknown')
  assert.equal(original.reply_body_complete, true)
  assert.notEqual((await send()).status, 200)
  assert.throws(() => initializeOwnerInquiryStore(f.options))
  f.save({ revision: 2 })
  assert.notEqual((await send()).status, 200)
  assert.equal(f.calls.admissions, 1)
  assert.equal(f.calls.executions, 1)
})

test('the dual one-use marker serializes independent processes without stale-lock recovery', async t => {
  const f = setup(t)
  const { configFile, storeDir } = f.options
  const program = [
    "import { reserve } from " + JSON.stringify(new URL('../../src/owner-inquiry/store.js', import.meta.url).href),
    "const [configFile,storeDir] = process.argv.slice(1)",
    "try { reserve({configFile,storeDir}); console.log('winner') } catch { console.log('denied') }",
  ].join('\n')
  const run = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', program, configFile, storeDir])
  const outcomes = await Promise.all([run(), run(), run(), run()])
  assert.equal(outcomes.filter(o => o.stdout.trim() === 'winner').length, 1)
  assert.equal((await f.result()).body.status, 'UNKNOWN')
  assert.notEqual((await f.resolve()).status, 200)
})

test('busy, authorization changes across async readiness and claim stop before consumption', async t => {
  const f = setup(t)
  const payload = await f.payload()
  f.executor.ready = async () => {
    f.save({ enabled: false })
    return true
  }
  assert.equal((await f.invoke('send', payload)).status, 403)
  f.save()
  f.executor.ready = async () => true
  f.executor.execute = async ({ claim }) => {
    f.save({ operations: ['result'] })
    claim()
    f.calls.admissions++
  }
  assert.equal((await f.invoke('send', payload)).status, 403)
  assert.equal((await f.result()).status, 404)
  assert.equal(f.calls.admissions, 0)
})

test('crash, expiry or send revocation after consumption: retain UNKNOWN, never recover by sending', async t => {
  for (const mode of ['crash', 'revoked', 'expired', 'token']) {
    const f = setup(t)
    const payload = await f.payload()
    f.executor.execute = async input => {
      input.claim()
      f.calls.admissions++
      if (mode === 'crash') throw new Error(f.basic + f.message)
      if (mode === 'revoked') f.save({ operations: ['result'] })
      if (mode === 'expired') f.clock.ms = f.config.expires_at
      if (mode === 'token') f.clock.ms += 60000
      input.assertAuthorized()
      f.calls.executions++
    }
    const failed = await f.invoke('send', payload)
    assert.notEqual(failed.status, 200)
    assert.ok(!JSON.stringify(failed).includes(f.basic))
    assert.equal(failed.body.reply_body, undefined)
    const original = await f.restart().invoke('result', { request_id: f.config.request_id }, f.basic)
    assert.equal(original.body.status, 'UNKNOWN')
    assert.deepEqual(original.body.retry_preconditions, ['query_original_request_only'])
    assert.equal(original.body.retryable, false)
    assert.equal(original.body.request_id, f.config.request_id)
    assert.notEqual((await f.invoke('send', payload)).status, 200)
    assert.equal(f.calls.admissions, 1)
    assert.equal(f.calls.executions, 0)
  }
})

test('missing or restored consumption evidence fences sends, including a copied directory pair', async t => {
  for (const mode of ['missing', 'store', 'both']) {
    const f = setup(t)
    const payload = await f.payload()
    const paths = [f.options.storeDir, f.authority]
    for (const dir of paths) cpSync(dir, dir + '.before', { recursive: true })
    assert.equal((await f.invoke('send', payload)).status, 200)
    for (const dir of mode === 'both' ? paths : [paths[0]]) {
      rmSync(dir, { recursive: true })
      if (mode !== 'missing') cpSync(dir + '.before', dir, { recursive: true })
    }
    assert.notEqual((await f.restart().invoke('send', payload, f.basic)).status, 200)
    assert.notEqual((await f.resolve()).status, 200)
    assert.equal(f.calls.executions, 1)
  }
})

test('exact multibyte paging with native reply ID, redaction and cursor binding', async t => {
  const raw = 'x'.repeat(6143) + '🥝中'.repeat(2900) + ' /private/path Bearer sample'
  const expected = raw.replace('/private/path', '[REDACTED]').replace('Bearer sample', 'Bearer [REDACTED]')
  const f = setup(t, { replyBody: raw })
  const execute = f.executor.execute
  f.executor.execute = async input => ({ ...await execute(input), replyMessageId: 'reply-test' })
  const first = await f.invoke('send', await f.payload())
  assert.equal(first.body.reply_body_bytes, Buffer.byteLength(expected))
  assert.equal(first.body.reply_body.length, 6143)
  assert.equal(first.body.reply_message_id_namespace, 'native_dsh')
  assert.equal(first.body.redacted, true)
  assert.equal((await f.result({ reply_cursor: 'c'.repeat(64) })).status, 400)
  const other = setup(t, { replyBody: raw })
  await other.invoke('send', await other.payload())
  assert.equal((await other.result({ reply_cursor: first.body.next_reply_cursor })).status, 400)
  let current = first.body, joined = ''
  while (true) {
    for (const key of ['agent_id', 'request_id', 'expires_at', 'task_scope_sha256', 'message_sha256']) {
      assert.equal(current[key], f.config[key])
    }
    assert.equal(current.reply_body_offset, Buffer.byteLength(joined))
    assert.equal(current.reply_body_sha256, sha256(expected))
    assert.equal(current.reply_message_id, 'reply-test')
    assert.ok(Buffer.byteLength(current.reply_body) <= 6144)
    joined += current.reply_body
    if (current.reply_body_complete) break
    current = (await f.result({ reply_cursor: current.next_reply_cursor })).body
  }
  assert.equal(current.next_reply_cursor, null)
  assert.equal(joined, expected)
  assert.equal(f.calls.executions, 1)
  for (const name of readdirSync(f.options.storeDir)) {
    const text = readFileSync(join(f.options.storeDir, name), 'utf8')
    for (const sensitive of ['Reviewed packet', 'private/path', 'Bearer sample', f.basic, 'unit-only']) {
      assert.ok(!text.includes(sensitive))
    }
  }
})

test('ambiguous coordinates, restoration failure and oversized answers never yield partial success', async t => {
  for (const change of [
    { sessionId: 'main' }, { sessionGeneration: '' }, { requestId: 'another' }, { agentId: 'agt_elsewhere' },
    { messageId: '' }, { turnId: null }, { turnId: -1 }, { turnId: Number.MAX_SAFE_INTEGER + 1 },
    { replyMessageId: 'user-test' }, { replyBody: '🐈'.repeat(16385) }, { replyBody: '' },
    { completed: false }, { restored: false }, { policyDigest: '0'.repeat(64) },
  ]) {
    const f = setup(t)
    const execute = f.executor.execute
    f.executor.execute = async input => ({ ...await execute(input), ...change })
    const failed = await f.invoke('send', await f.payload())
    assert.equal(failed.body.status, 'UNKNOWN')
    assert.equal(failed.body.reply_body, undefined)
    assert.equal((await f.result()).body.status, 'UNKNOWN')
    assert.equal(f.calls.executions, 1)
  }
})

test('corrupt, missing or unsealed original never yields a substitute answer', async t => {
  for (const mode of ['corrupt', 'missing', 'unsealed']) {
    const f = setup(t)
    assert.equal((await f.invoke('send', await f.payload())).status, 200)
    const file = join(f.options.storeDir, 'inquiry.result')
    if (mode === 'corrupt') writeFileSync(file, '{"reply_body":"replacement"}')
    else unlinkSync(mode === 'missing' ? file : join(f.options.storeDir, 'inquiry.seal'))
    const result = await f.result()
    assert.equal(result.body.status, 'UNKNOWN')
    assert.equal(result.body.reply_body, undefined)
    assert.equal(f.calls.executions, 1)
  }
})

test('admission and read deadlines differ, full revocation and expiry hide prior replies but preserve fences', async t => {
  const f = setup(t)
  const payload = await f.payload()
  const sent = await f.invoke('send', payload)
  f.save({ operations: ['result'] })
  f.clock.ms = f.config.expires_at
  assert.equal((await f.invoke('send', payload)).status, 403)
  assert.deepEqual((await f.result()).body, sent.body)
  f.save({ enabled: false })
  const denied = await f.result()
  assert.equal(denied.status, 403)
  assert.equal(denied.body.request_id, undefined)
  f.save({ operations: ['result'] })
  f.clock.ms = f.config.result_until
  assert.equal((await f.result()).status, 410)
  assert.deepEqual(readdirSync(f.options.storeDir), [])
  assert.ok(existsSync(join(f.authority, '.owner-inquiry-consumed')))
  f.save()
  f.clock.ms -= 360000
  assert.notEqual((await f.invoke('send', payload)).status, 200)
  assert.equal(f.calls.executions, 1)
})

test('once admitted, result-only mode can settle the same authorized report after the access token expires', async t => {
  const f = setup(t)
  const execute = f.executor.execute
  f.executor.execute = async input => {
    const outcome = await execute(input)
    f.clock.ms = f.config.expires_at
    f.save({ operations: ['result'] })
    return outcome
  }
  const denied = await f.invoke('send', await f.payload())
  assert.equal(denied.status, 401)
  assert.equal(denied.body.reply_body, undefined)
  assert.equal((await f.result()).body.reply_status, 'available')
  assert.equal(f.calls.executions, 1)
})

test('losing the final response write after a native result remains fenced across restart', async t => {
  const f = setup(t)
  const execute = f.executor.execute
  f.executor.execute = async input => {
    const outcome = await execute(input)
    writeFileSync(join(f.options.storeDir, 'inquiry.seal'), '', { mode: 0o600 })
    return outcome
  }
  const payload = await f.payload()
  const failed = await f.invoke('send', payload)
  assert.equal(failed.body.status, 'UNKNOWN')
  assert.equal(failed.body.reply_body, undefined)
  assert.equal((await f.restart().invoke('result', { request_id: f.config.request_id }, f.basic)).body.status, 'UNKNOWN')
  assert.notEqual((await f.invoke('send', payload)).status, 200)
  assert.equal(f.calls.executions, 1)
})
