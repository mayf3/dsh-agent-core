/**
 * P0-3 Owner-Guard Mutual Exclusion & Race Conformance Suite
 *
 * Mirror of formal/owner-guard/OwnerMutex.lean:
 *   - Backward-compatible lock format (line 1 = PID, line 2 = unique token)
 *   - Fail-closed on unverifiable/empty lock files (no wrongful seizure)
 *   - Exact deterministic interleaving of the Legacy counterexample (B vs C on dead A)
 *   - Fast-path D racing inside C's reclaim-unlink -> reclaim-publish window
 *   - Exact `(dev, ino, pid, token)` guarded release safety
 *   - Real multi-process contention stress test (8 concurrent Node processes on dead lock)
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  acquireOwnerLock,
  apply,
  parseOwnerLock,
  readLockIdentity,
  releaseOwnerLock,
} from '../src/index.js'

const INDEX_PATH = fileURLToPath(new URL('../src/index.js', import.meta.url))

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'owner-guard-test-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('basic acquire/release: line 1 is backward-compatible PID, line 2 is token, zero leftover tmp/reclaim', () => {
  withTempDir((dir) => {
    const lockPath = join(dir, 'demo-owner.lock')
    const lease = acquireOwnerLock(lockPath, { pid: 2001, pidAlive: () => true })
    assert.equal(lease.pid, 2001)
    assert.ok(typeof lease.token === 'string' && lease.token.length > 0)
    assert.ok(Number.isInteger(lease.ino))

    // Backward-compatible line-1 PID parsing (used by scripts/process-model-demo.mjs).
    const raw = readFileSync(lockPath, 'utf8')
    assert.equal(Number.parseInt(raw.trim().split('\n')[0], 10), 2001)
    assert.deepEqual(parseOwnerLock(raw), { pid: 2001, token: lease.token })
    assert.deepEqual(readdirSync(dir), ['demo-owner.lock'])

    assert.equal(releaseOwnerLock(lease), true)
    assert.equal(existsSync(lockPath), false)
  })
})

test('same-process re-entry returns existing lease; live other process is rejected without modifying lock', () => {
  withTempDir((dir) => {
    const lockPath = join(dir, 'demo-owner.lock')
    const livePids = new Set([2001, 2002])
    const lease1 = acquireOwnerLock(lockPath, { pid: 2001, pidAlive: (p) => livePids.has(p) })
    const reentered = acquireOwnerLock(lockPath, { pid: 2001, pidAlive: (p) => livePids.has(p) })
    assert.equal(reentered.reentered, true)
    assert.equal(reentered.ino, lease1.ino)
    assert.equal(reentered.token, lease1.token)

    assert.throws(
      () => acquireOwnerLock(lockPath, { pid: 2002, pidAlive: (p) => livePids.has(p) }),
      /already owned by live process 2001/,
    )
    const after = readLockIdentity(lockPath)
    assert.equal(after.kind, 'holder')
    assert.equal(after.pid, 2001)
    assert.equal(after.ino, lease1.ino)
    assert.equal(after.token, lease1.token)
  })
})

test('unverifiable / empty / corrupt lock file fails closed and is never deleted', () => {
  withTempDir((dir) => {
    for (const content of ['', '   \n', 'not-a-pid\n', '0\n', '-5\n']) {
      const lockPath = join(dir, `corrupt-${Math.random().toString(36).slice(2)}.lock`)
      writeFileSync(lockPath, content, 'utf8')
      assert.throws(
        () => acquireOwnerLock(lockPath, { pid: 2001, pidAlive: () => false }),
        /unverifiable identity/,
      )
      assert.equal(existsSync(lockPath), true, 'unverifiable lock must never be unlinked')
    }
  })
})

test('legacy 1-line dead-owner lock is cleanly reclaimed and replaced with atomic 2-line lock', () => {
  withTempDir((dir) => {
    const lockPath = join(dir, 'demo-owner.lock')
    writeFileSync(lockPath, '1001\n', 'utf8')
    const livePids = new Set([2002])
    const lease = acquireOwnerLock(lockPath, { pid: 2002, pidAlive: (p) => livePids.has(p) })
    assert.equal(lease.pid, 2002)
    assert.ok(typeof lease.token === 'string' && lease.token.length > 0)
    assert.deepEqual(readdirSync(dir), ['demo-owner.lock'])
  })
})

test('Lean counterexample interleaving (B paused before reclaim while C takes over dead A): B MUST refuse and preserve C lock', () => {
  withTempDir((dir) => {
    const lockPath = join(dir, 'demo-owner.lock')
    // Dead process A (pid 1001) left stale lock on disk.
    writeFileSync(lockPath, '1001\n', 'utf8')
    const livePids = new Set([2002, 3003])
    const pidAlive = (p) => livePids.has(p)

    let leaseC = null
    // Process B (2002) observes dead A, then pauses right before acquiring `.reclaim`.
    // During that pause, process C (3003) runs to completion and acquires ownership!
    assert.throws(
      () => acquireOwnerLock(lockPath, {
        pid: 2002,
        pidAlive,
        hooks: {
          beforeReclaimAcquire() {
            leaseC = acquireOwnerLock(lockPath, { pid: 3003, pidAlive })
          },
        },
      }),
      /already owned by live process 3003/,
    )
    assert.ok(leaseC !== null && leaseC.pid === 3003, 'C must hold ownership')
    const disk = readLockIdentity(lockPath)
    assert.equal(disk.kind, 'holder')
    assert.equal(disk.pid, 3003)
    assert.equal(disk.ino, leaseC.ino, 'B must NEVER unlink C live lock inode')
    assert.equal(disk.token, leaseC.token)
    assert.deepEqual(readdirSync(dir), ['demo-owner.lock'], '.reclaim must be cleanly released')
  })
})

test('fast-path process D wins immediately after C unlinks dead A: C sees EEXIST, releases .reclaim, and refuses live D', () => {
  withTempDir((dir) => {
    const lockPath = join(dir, 'demo-owner.lock')
    writeFileSync(lockPath, '1001\n', 'utf8')
    const livePids = new Set([3003, 4004])
    const pidAlive = (p) => livePids.has(p)

    let leaseD = null
    assert.throws(
      () => acquireOwnerLock(lockPath, {
        pid: 3003,
        pidAlive,
        hooks: {
          beforeReclaimPublish() {
            // C just unlinked dead A; fast-path D slips in before C calls linkSync!
            leaseD = acquireOwnerLock(lockPath, { pid: 4004, pidAlive })
          },
        },
      }),
      /already owned by live process 4004/,
    )
    assert.ok(leaseD !== null && leaseD.pid === 4004)
    const disk = readLockIdentity(lockPath)
    assert.equal(disk.kind, 'holder')
    assert.equal(disk.pid, 4004)
    assert.equal(disk.ino, leaseD.ino)
    assert.equal(disk.token, leaseD.token)
    assert.deepEqual(readdirSync(dir), ['demo-owner.lock'])
  })
})

test('releaseOwnerLock never deletes another owner lock (inode/token mismatch guard)', () => {
  withTempDir((dir) => {
    const lockPath = join(dir, 'demo-owner.lock')
    const lease1 = acquireOwnerLock(lockPath, { pid: 2001, pidAlive: () => true })
    assert.equal(releaseOwnerLock(lease1), true)
    const lease2 = acquireOwnerLock(lockPath, { pid: 2002, pidAlive: () => true })

    // Stale lease1 attempting release MUST NOT delete lease2's lock.
    assert.equal(releaseOwnerLock(lease1), false)
    // Even forged lease with matching pid=2002 but wrong token MUST NOT delete lease2's lock.
    assert.equal(releaseOwnerLock({ ...lease2, token: 'wrong-token' }), false)
    const disk = readLockIdentity(lockPath)
    assert.equal(disk.kind, 'holder')
    assert.equal(disk.pid, 2002)
    assert.equal(disk.token, lease2.token)
    assert.equal(releaseOwnerLock(lease2), true)
  })
})

test('apply(ctx) plugin lifecycle acquires and cleans up via ctx.effect', () => {
  withTempDir((dir) => {
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    let teardown
    try {
      apply({
        logger: {},
        effect(register) { teardown = register() },
      })
      const disk = readLockIdentity(join(dir, 'demo-owner.lock'))
      assert.equal(disk.kind, 'holder')
      assert.equal(disk.pid, process.pid)
      assert.ok(typeof teardown === 'function')
      teardown()
      assert.equal(existsSync(join(dir, 'demo-owner.lock')), false)
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
  })
})

test('real multi-process contention (8 concurrent Node processes racing on dead lock): strictly 1 live winner', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-guard-mp-'))
  try {
    const lockPath = join(dir, 'demo-owner.lock')
    // Seed a guaranteed-dead PID (use a short-lived child that exits immediately).
    const deadPid = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
      p.on('exit', () => resolve(p.pid))
      p.on('error', reject)
    })
    writeFileSync(lockPath, `${deadPid}\n`, 'utf8')

    // Spawn 8 real concurrent contender processes. The winner stays alive for 400ms
    // so all 7 losers contend while the winner holds ownership.
    const workerCode = `
      import { acquireOwnerLock, releaseOwnerLock } from ${JSON.stringify(INDEX_PATH)};
      try {
        const lease = acquireOwnerLock(${JSON.stringify(lockPath)});
        console.log(JSON.stringify({ ok: true, pid: process.pid, ino: lease.ino, token: lease.token }));
        setTimeout(() => {
          releaseOwnerLock(lease);
          process.exit(0);
        }, 450);
      } catch (err) {
        console.log(JSON.stringify({ ok: false, pid: process.pid, error: err.message }));
        process.exit(2);
      }
    `
    const runners = Array.from({ length: 8 }, () => new Promise((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { err += d })
      child.on('exit', (code) => {
        let parsed = null
        try { parsed = JSON.parse(out.trim()) } catch { /* noop */ }
        resolve({ code, parsed, out, err })
      })
    }))

    const results = await Promise.all(runners)
    const winners = results.filter((r) => r.parsed?.ok === true)
    const losers = results.filter((r) => r.parsed?.ok === false)
    assert.equal(winners.length, 1, `expected strictly 1 live owner, got ${winners.length}: ${JSON.stringify(results)}`)
    assert.equal(losers.length, 7, `expected 7 losers, got ${losers.length}`)
    assert.equal(existsSync(lockPath), false, 'winner must clean up lock on graceful exit')
    assert.deepEqual(readdirSync(dir), [], 'no leftover .tmp or .reclaim files')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
