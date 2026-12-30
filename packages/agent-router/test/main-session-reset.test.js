import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, stat, truncate, utimes, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  mostRecentBoundaryMs,
  createMainResetReaper,
  readMainGenerationStartedAt,
  maybeRolloverStaleMain,
} from '../src/main-session-reset.js'

test('AC3: mostRecentBoundaryMs computes Asia/Shanghai 04:00 boundary accurately', () => {
  // 2026-12-23 09:00 +08:00 => boundary is 2026-12-23 04:00 +08:00
  const nowAfter = Date.parse('2026-12-23T09:00:00+08:00')
  assert.equal(mostRecentBoundaryMs(nowAfter, '04:00', 'Asia/Shanghai'), Date.parse('2026-12-23T04:00:00+08:00'))

  // 2026-12-23 02:30 +08:00 => boundary is yesterday 2026-12-22 04:00 +08:00
  const nowBefore = Date.parse('2026-12-23T02:30:00+08:00')
  assert.equal(mostRecentBoundaryMs(nowBefore, '04:00', 'Asia/Shanghai'), Date.parse('2026-12-22T04:00:00+08:00'))
})

test('AC5/AC7/AC9/AC13/AC15: stale main rolls over based on header createdAt even when mtime is refreshed after boundary', async () => {
  const home = await mkdtemp(join(tmpdir(), 'msr-test-'))
  try {
    const mainDir = join(home, 'sessions', '--proj--', 'main')
    const cronDir = join(home, 'sessions', '--proj--', 'cron-run-123')
    await mkdir(mainDir, { recursive: true })
    await mkdir(cronDir, { recursive: true })
    const mainFile = join(mainDir, 'session.jsonl')
    const createdYesterday = Date.parse('2026-12-22T10:00:00+08:00')
    await writeFile(mainFile, JSON.stringify({ type: 'session', id: 'main', createdAt: createdYesterday }) + '\n{"type":"append"}\n')
    await writeFile(join(cronDir, 'session.jsonl'), '{"type":"session","id":"cron-run-123"}\n')

    // AC15: simulate cron/background append AFTER 04:00 boundary refreshing mtime to 08:30
    const afterBoundary = new Date('2026-12-23T08:30:00+08:00')
    await utimes(mainFile, afterBoundary, afterBoundary)
    assert.equal(await readMainGenerationStartedAt(mainFile), createdYesterday)

    const stopped = []
    const nowMs = Date.parse('2026-12-23T09:00:00+08:00')
    const res = await maybeRolloverStaleMain({
      agent: { id: 'agt_hr-agent', mainSessionReset: { mode: 'daily', at: '04:00', timezone: 'Asia/Shanghai' } },
      agentHomeDir: home,
      registry: {
        reapForMainReset: async (id) => { stopped.push(id); return true },
        lifecycleSlotSnapshot: () => ({ state: 'EMPTY' }),
      },
      nowMs,
    })

    assert.equal(res.rolledOver, true)
    assert.deepEqual(stopped, ['agt_hr-agent'])
    // Old main moved out of sessions root into sessions-archive/<ts>/main
    await assert.rejects(() => stat(mainDir), /ENOENT/)
    const archived = await readFile(join(res.archiveTarget, 'session.jsonl'), 'utf8')
    assert.match(archived, /"id":"main"/)
    // AC9: non-main session untouched
    assert.ok((await stat(join(cronDir, 'session.jsonl'))).isFile())
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('AC4/AC10: fresh main created after boundary does NOT roll over', async () => {
  const home = await mkdtemp(join(tmpdir(), 'msr-fresh-'))
  try {
    const mainDir = join(home, 'sessions', '--proj--', 'main')
    await mkdir(mainDir, { recursive: true })
    const createdToday = Date.parse('2026-12-23T05:00:00+08:00')
    await writeFile(join(mainDir, 'session.jsonl'), JSON.stringify({ type: 'session', id: 'main', createdAt: createdToday }) + '\n')

    let stopCalled = false
    const res = await maybeRolloverStaleMain({
      agent: { id: 'agt_hr-agent', mainSessionReset: { mode: 'daily', at: '04:00', timezone: 'Asia/Shanghai' } },
      agentHomeDir: home,
      registry: { reapForMainReset: async () => { stopCalled = true } },
      nowMs: Date.parse('2026-12-23T09:00:00+08:00'),
    })
    assert.equal(res.rolledOver, false)
    assert.equal(res.reason, 'fresh')
    assert.equal(stopCalled, false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('AC11: main-session-reset.js contains zero channel-specific branches', async () => {
  const src = await readFile(new URL('../src/main-session-reset.js', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /feishu|mobile/i)
})

test('default 3 MiB threshold waits for reap after stop, and checks ownership again before rename', async t => {
  const home = await mkdtemp(join(tmpdir(), 'msr-limit-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'sessions', 'project', 'main')
  const file = join(dir, 'session.jsonl')
  const nowMs = Date.parse('2026-12-23T12:00:00Z')
  const agent = { id: 'agt_reset', mainSessionReset: { mode: 'daily', at: '04:00', timezone: 'UTC' } }
  await mkdir(dir, { recursive: true })
  await writeFile(file, JSON.stringify({ createdAt: nowMs }) + '\n')
  const stopped = Promise.withResolvers()
  const exited = Promise.withResolvers()
  const proc = { executions: new Map(), stop: () => stopped.resolve() }
  const slots = new Map([[agent.id, { state: 'READY', processRef: proc }]])
  const registry = {
    reapForMainReset: createMainResetReaper(slots, (id, ref) => {
      assert.equal(ref, proc)
      slots.set(id, { state: 'REAP' })
      return { reapPromise: exited.promise }
    }, 2000),
    lifecycleSlotSnapshot: () => ({ state: 'STARTUP' }),
  }
  const run = () => maybeRolloverStaleMain({ agent, agentHomeDir: home, registry, nowMs })
  await truncate(file, 3 * 1024 * 1024 - 1)
  assert.equal((await run()).reason, 'fresh')
  await truncate(file, 3 * 1024 * 1024)
  const pending = run()
  await stopped.promise
  assert.equal(run(), pending)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(slots.get(agent.id).state, 'REAP')
  slots.delete(agent.id)
  exited.resolve()
  assert.equal((await pending).reason, 'busy')
  assert.equal((await stat(file)).size, 3 * 1024 * 1024)
  registry.lifecycleSlotSnapshot = () => ({ state: 'EMPTY' })
  assert.equal((await run()).rolledOver, true)
})
