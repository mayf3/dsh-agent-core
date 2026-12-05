/**
 * @agent-core/owner-guard — single-owner guard for the process-model runtime.
 *
 * Enforces the "one Agent → one DSH process" write exclusivity contract at
 * process boot time: the first plugin to apply in the composition acquires an
 * exclusive owner lock for the agent's home and keeps it for the process
 * lifetime; any second process booting the same agent home fails fast with a
 * loud error and never serves.
 *
 * Hardened mutual-exclusion protocol (verified in formal/owner-guard/OwnerMutex.lean):
 * 1. Atomic identity publish: write complete `<pid>\n<token>\n` + fsync to a
 *    unique temp file (mode 0o600), then publish atomically via `linkSync`.
 *    Line 1 stays `<pid>` for backward compatibility with existing readers.
 *    There is no reachable empty/partial lock-file window.
 * 2. Inode-coupled reads: `openSync` + `fstatSync` + `readFileSync(fd)` reads
 *    `(dev, ino)` and `(pid, token)` from the exact same inode. Unverifiable or
 *    corrupt artifacts are never deleted (fail closed).
 * 3. Serialized stale-lock reclamation: dead-owner cleanup (`ESRCH`) acquires
 *    an atomic `<lockPath>.reclaim` mutex, freshly re-reads `lockPath` under
 *    that mutex to confirm the holder is still dead, unlinks the stale lock,
 *    and immediately publishes the new owner lock via `linkSync` BEFORE
 *    releasing `.reclaim`. A live holder discovered on re-read is never
 *    unlinked and fails fast.
 * 4. Exact-identity release: `releaseOwnerLock(lease)` unlinks `lockPath` only
 *    when the on-disk file still matches `(dev, ino, pid, token)`.
 *
 * Explicit POSIX boundary assumptions (documented in OwnerMutex.lean):
 * - PID non-reuse during a lock's lifetime (production supervisor registries or
 *   flock(2) would eliminate PID reuse and crash-inside-reclaim recovery).
 * - Zero external dependencies: only Node builtins, synchronous `apply(ctx)`.
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Stable plugin name referenced by bundle patches. */
export const name = 'demo-owner-guard'

/** No service dependencies: the guard must run before anything else mounts. */
export const inject = []

const PID_LINE_RE = /^[1-9][0-9]*$/
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))

function defaultSleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms)
}

/** True when `pid` refers to a live process (ESRCH = dead, EPERM = alive). */
export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    return true // EPERM: exists but owned by another user — alive.
  }
}

/**
 * Parse lock file content:
 *   line 1: strictly positive decimal integer PID (backward-compatible format)
 *   line 2 (optional for legacy stale locks): non-empty unique owner token
 */
export function parseOwnerLock(raw) {
  if (typeof raw !== 'string') return null
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const pidLine = (lines[0] ?? '').trim()
  if (!PID_LINE_RE.test(pidLine)) return null
  const pid = Number.parseInt(pidLine, 10)
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  const tokenLine = (lines[1] ?? '').trim()
  return { pid, token: tokenLine === '' ? null : tokenLine }
}

/** Read `(dev, ino)` and `(pid, token)` from the exact same open inode. */
export function readLockIdentity(lockPath) {
  let fd
  try {
    fd = openSync(lockPath, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'missing' }
    throw error
  }
  try {
    const stat = fstatSync(fd)
    const raw = readFileSync(fd, 'utf8')
    const parsed = parseOwnerLock(raw)
    if (parsed === null) {
      return { kind: 'unverifiable', dev: stat.dev, ino: stat.ino, raw }
    }
    return {
      kind: 'holder',
      pid: parsed.pid,
      token: parsed.token,
      dev: stat.dev,
      ino: stat.ino,
      raw,
    }
  } finally {
    closeSync(fd)
  }
}

function sameIdentity(a, b) {
  return a !== null && b !== null
    && a.dev === b.dev
    && a.ino === b.ino
    && a.pid === b.pid
    && a.token === b.token
}

/**
 * Atomically publish a lock artifact carrying full `<pid>\n<token>\n` identity.
 * Returns `{ acquired: true, lease }` if `linkSync` won, or `{ acquired: false }`
 * on `EEXIST`. Never leaves an empty/partial file at `targetPath`.
 */
function publishAtomic(targetPath, pid, token) {
  const payload = Buffer.from(`${pid}\n${token}\n`, 'utf8')
  const tmpPath = `${targetPath}.${pid}.${token}.tmp`
  let fd
  let stat
  try {
    fd = openSync(tmpPath, 'wx', 0o600)
    try {
      let offset = 0
      while (offset < payload.length) {
        offset += writeSync(fd, payload, offset, payload.length - offset)
      }
      fsyncSync(fd)
      stat = fstatSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    try { unlinkSync(tmpPath) } catch { /* best-effort cleanup */ }
    throw error
  }
  try {
    linkSync(tmpPath, targetPath)
    return {
      acquired: true,
      lease: { lockPath: targetPath, pid, token, dev: stat.dev, ino: stat.ino },
    }
  } catch (error) {
    if (error?.code === 'EEXIST') return { acquired: false }
    throw error
  } finally {
    try { unlinkSync(tmpPath) } catch { /* remove staging link */ }
  }
}

/** Unlink a lock file only when the on-disk file still matches `lease` exactly. */
export function releaseOwnerLock(lease) {
  if (!lease || typeof lease.lockPath !== 'string') return false
  try {
    const current = readLockIdentity(lease.lockPath)
    if (current.kind !== 'holder') return false
    if (!sameIdentity(current, lease)) return false
    unlinkSync(lease.lockPath)
    return true
  } catch {
    // ENOENT already released; anything else is best-effort by contract.
    return false
  }
}

function liveOwnerError(lockPath, holderPid) {
  return new Error(
    `demo-owner-guard: agent home is already owned by live process ${holderPid} `
    + `(lock ${lockPath}); refusing to start a second owner process`,
  )
}

function unverifiableError(lockPath) {
  return new Error(
    `demo-owner-guard: owner lock ${lockPath} has unverifiable identity; `
    + 'refusing to delete or overwrite an unprovable lock',
  )
}

/**
 * Acquire the owner lock for `lockPath`; returns a lease `{ lockPath, pid, token, dev, ino }`.
 * Throws when another live process owns this home or when the lock cannot be verified dead.
 *
 * @param {string} lockPath
 * @param {object} [opts]
 * @param {object} [opts.logger]
 * @param {number} [opts.pid] - process PID override (tests)
 * @param {() => string} [opts.makeToken] - unique token generator override (tests)
 * @param {(pid: number) => boolean} [opts.pidAlive] - liveness oracle override (tests)
 * @param {(ms: number) => void} [opts.sleepSync] - backoff sleep override (tests)
 * @param {number} [opts.maxAttempts] - bounded outer acquisition loop (default 20)
 * @param {number} [opts.reclaimBackoffMs] - backoff when a live reclaimer holds .reclaim (default 15ms)
 * @param {object} [opts.hooks] - deterministic interleaving test hooks
 */
export function acquireOwnerLock(lockPath, opts = {}) {
  const logger = opts.logger
  const myPid = opts.pid ?? process.pid
  const makeToken = opts.makeToken ?? randomUUID
  const pidAlive = opts.pidAlive ?? isPidAlive
  const sleepSync = opts.sleepSync ?? defaultSleepSync
  const maxAttempts = opts.maxAttempts ?? 20
  const reclaimBackoffMs = opts.reclaimBackoffMs ?? 15
  const hooks = opts.hooks ?? {}
  const reclaimPath = `${lockPath}.reclaim`

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const myToken = makeToken()
    const fast = publishAtomic(lockPath, myPid, myToken)
    if (fast.acquired) {
      logger?.info?.(`demo-owner-guard: acquired ${lockPath} (pid ${myPid})`)
      return fast.lease
    }

    const observed = readLockIdentity(lockPath)
    if (observed.kind === 'missing') continue
    if (observed.kind === 'unverifiable') throw unverifiableError(lockPath)
    if (observed.pid === myPid) {
      return {
        lockPath,
        pid: observed.pid,
        token: observed.token,
        dev: observed.dev,
        ino: observed.ino,
        reentered: true,
      }
    }
    if (pidAlive(observed.pid)) {
      throw liveOwnerError(lockPath, observed.pid)
    }

    // Observed dead owner — serialize reclamation via atomic `.reclaim` mutex.
    hooks.beforeReclaimAcquire?.({ lockPath, observed, attempt })
    const reclaimToken = makeToken()
    const reclaim = publishAtomic(reclaimPath, myPid, reclaimToken)
    if (!reclaim.acquired) {
      const recInfo = readLockIdentity(reclaimPath)
      if (recInfo.kind === 'missing') continue
      if (recInfo.kind === 'unverifiable') {
        throw new Error(`demo-owner-guard: reclaim marker ${reclaimPath} has unverifiable identity`)
      }
      if (pidAlive(recInfo.pid)) {
        // Another live process is reclaiming right now; wait briefly and re-inspect lockPath.
        sleepSync(reclaimBackoffMs)
        continue
      }
      // Dead crashed reclaimer left `.reclaim` behind: verify unchanged before unlinking.
      const recheckRec = readLockIdentity(reclaimPath)
      if (recheckRec.kind === 'holder' && sameIdentity(recheckRec, recInfo) && !pidAlive(recheckRec.pid)) {
        try { unlinkSync(reclaimPath) } catch (err) { if (err?.code !== 'ENOENT') throw err }
      }
      continue
    }

    try {
      // Under `.reclaim`, freshly re-read `lockPath` from disk (same-inode open+fstat+read).
      const fresh = readLockIdentity(lockPath)
      if (fresh.kind === 'unverifiable') throw unverifiableError(lockPath)
      if (fresh.kind === 'holder') {
        if (fresh.pid === myPid) {
          return {
            lockPath,
            pid: fresh.pid,
            token: fresh.token,
            dev: fresh.dev,
            ino: fresh.ino,
            reentered: true,
          }
        }
        if (pidAlive(fresh.pid)) {
          // Another live process already took over before we entered `.reclaim`.
          // Never unlink its live lock!
          throw liveOwnerError(lockPath, fresh.pid)
        }
        // Re-confirm we still own `.reclaim` immediately before unlinking stale `lockPath`.
        const stillMine = readLockIdentity(reclaimPath)
        if (stillMine.kind !== 'holder' || !sameIdentity(stillMine, reclaim.lease)) {
          continue
        }
        hooks.beforeStaleUnlink?.({ lockPath, fresh, reclaimLease: reclaim.lease })
        logger?.warn?.(
          `demo-owner-guard: removing stale owner lock ${lockPath} held by dead pid ${fresh.pid}`,
        )
        try {
          unlinkSync(lockPath)
        } catch (unlinkError) {
          if (unlinkError?.code !== 'ENOENT') throw unlinkError
        }
      }

      // Immediately publish our own lock while STILL holding `.reclaim`.
      hooks.beforeReclaimPublish?.({ lockPath, reclaimLease: reclaim.lease })
      const nextToken = makeToken()
      const published = publishAtomic(lockPath, myPid, nextToken)
      if (published.acquired) {
        logger?.info?.(`demo-owner-guard: acquired ${lockPath} after stale reclaim (pid ${myPid})`)
        return published.lease
      }
      // A fast-path process published `lockPath` in the instant after unlink;
      // release `.reclaim` and loop to inspect (and refuse if that process is live).
    } finally {
      releaseOwnerLock(reclaim.lease)
    }
  }

  throw new Error(`demo-owner-guard: could not acquire owner lock ${lockPath}`)
}

/**
 * Mount the guard: acquire synchronously (fail-fast before serving) and
 * release on teardown.
 * @param ctx - plugin context.
 */
export function apply(ctx) {
  const lockPath = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'demo-owner.lock')
  const lease = acquireOwnerLock(lockPath, { logger: ctx.logger })
  ctx.effect(() => () => {
    if (!lease.reentered) releaseOwnerLock(lease)
  })
}
