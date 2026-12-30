/**
 * @agent-core/agent-router/src/main-session-reset.js — MAIN_SESSION_RESET_V1
 * lazy daily rollover for canonical `main` trajectories.
 *
 * Freshness authority (GENERATION_FRESHNESS_AMEND):
 *   main_generation_started_at = native session.jsonl line-1 header `createdAt`.
 *   NEVER uses file mtime (cron/background appends update mtime and must not
 *   cancel the next human/main rollover).
 */

import { renameSync } from 'node:fs'
import { mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

const DEFAULT_MAX_BYTES = 3 * 1024 * 1024
const flightsByRegistry = new WeakMap()

function wallClockParts(epochMs, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const map = Object.fromEntries(fmt.formatToParts(new Date(epochMs)).map(p => [p.type, p.value]))
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
  }
}

/**
 * Convert a local wall-clock date/time in `timeZone` to UTC epoch ms (DST-safe
 * two-pass fixed-point adjustment).
 */
function zonedWallClockToUtcMs(year, month, day, hour, minute, timeZone) {
  let guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  for (let i = 0; i < 3; i++) {
    const got = wallClockParts(guess, timeZone)
    const gotAsUtc = Date.UTC(got.year, got.month - 1, got.day, got.hour, got.minute, got.second, 0)
    const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
    const diff = targetAsUtc - gotAsUtc
    if (diff === 0) break
    guess += diff
  }
  return guess
}

/**
 * Compute the most recent daily boundary <= nowMs at local wall-clock `at` ("HH:MM")
 * in IANA `timeZone`.
 */
export function mostRecentBoundaryMs(nowMs, at, timeZone) {
  const [hh, mm] = at.split(':').map(Number)
  const nowParts = wallClockParts(nowMs, timeZone)
  const todayBoundary = zonedWallClockToUtcMs(nowParts.year, nowParts.month, nowParts.day, hh, mm, timeZone)
  if (todayBoundary <= nowMs) return todayBoundary
  // Step back 1 calendar day in UTC and re-anchor to local wall-clock.
  const prevUtc = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day - 1, 12, 0, 0))
  return zonedWallClockToUtcMs(
    prevUtc.getUTCFullYear(),
    prevUtc.getUTCMonth() + 1,
    prevUtc.getUTCDate(),
    hh,
    mm,
    timeZone,
  )
}

/**
 * Read line-1 header `createdAt` (epoch ms or ISO string) from session.jsonl.
 * Returns null if file does not exist or has no valid header createdAt.
 */
export async function readMainGenerationStartedAt(sessionJsonlPath) {
  let raw
  try {
    raw = await readFile(sessionJsonlPath, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
  const firstLine = raw.split('\n', 1)[0]?.trim()
  if (!firstLine) return null
  const header = JSON.parse(firstLine)
  const createdAt = header?.createdAt
  if (typeof createdAt === 'number' && Number.isFinite(createdAt)) return createdAt
  if (typeof createdAt === 'string' && createdAt !== '') {
    const parsed = Date.parse(createdAt)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/**
 * Locate `$DSH_HOME/sessions/<projectKey>/main` directories.
 * 0 => fresh, 1 => candidate, >1 => fail-loud duplicate-id error.
 */
export async function findMainSessionDirs(agentHomeDir) {
  const sessionsRoot = join(agentHomeDir, 'sessions')
  let entries
  try {
    entries = await readdir(sessionsRoot, { withFileTypes: true })
  } catch (err) {
    if (err?.code === 'ENOENT') return []
    throw err
  }
  const found = []
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const mainDir = join(sessionsRoot, ent.name, 'main')
    try {
      const st = await stat(mainDir)
      if (st.isDirectory()) found.push(mainDir)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
  }
  return found
}

function formatArchiveStamp(epochMs) {
  return new Date(epochMs).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

// Keep the idle check, exact ownership CAS and start of shutdown in one JS turn.
export function createMainResetReaper(slots, casReapSlot, maxReapWaitMs) {
  return async function reapForMainReset(agentId) {
    const slot = slots.get(agentId)
    if (!slot) return true
    const proc = slot.processRef
    if (slot.state !== 'READY' || proc?.executions?.size !== 0
        || proc.turnInFlight || proc.turnQueueEntries?.length) return false
    const shutdown = proc.shutdown ?? proc.stop
    if (typeof shutdown !== 'function') return false
    const fence = casReapSlot(agentId, proc, 'main_session_reset')
    if (!fence) return false
    let timer
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(
          new Error(`main-session-reset: timed out waiting for ${agentId} to exit`),
          { code: 'MAIN_SESSION_RESET_REAP_TIMEOUT' },
        )), maxReapWaitMs)
        timer.unref()
      })
      await Promise.race([Promise.all([shutdown.call(proc), fence.reapPromise]), timeout])
      return !slots.has(agentId)
    } finally {
      clearTimeout(timer)
    }
  }
}

// A registry owns one namespace of agent IDs. Join before the first disk read.
export function maybeRolloverStaleMain(options) {
  const { agent, registry } = options
  if (agent?.mainSessionReset?.mode !== 'daily') {
    return Promise.resolve({ rolledOver: false, reason: 'policy_never' })
  }
  let flights = flightsByRegistry.get(registry)
  if (!flights) {
    flights = new Map()
    flightsByRegistry.set(registry, flights)
  }
  if (!flights.has(agent.id)) {
    const flight = rollover(options).finally(() => flights.delete(agent.id))
    flights.set(agent.id, flight)
  }
  return flights.get(agent.id)
}

async function rollover({
  agent,
  agentHomeDir,
  registry,
  nowMs = Date.now(),
  log,
}) {
  const policy = agent.mainSessionReset
  if (!agentHomeDir) {
    return { rolledOver: false, reason: 'no_home_dir' }
  }
  const mainDirs = await findMainSessionDirs(agentHomeDir)
  if (mainDirs.length === 0) {
    return { rolledOver: false, reason: 'no_main_dir' }
  }
  if (mainDirs.length > 1) {
    throw Object.assign(
      new Error(`main-session-reset: duplicate main session directories for ${agent.id}: ${mainDirs.join(', ')}`),
      { code: 'MAIN_SESSION_RESET_DUPLICATE_MAIN', agentId: agent.id, mainDirs },
    )
  }
  const mainDir = mainDirs[0]
  const sessionFile = join(mainDir, 'session.jsonl')
  const before = await stat(sessionFile, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!before) return { rolledOver: false, reason: 'no_session_header' }
  const startedAt = await readMainGenerationStartedAt(sessionFile)
  if (startedAt === null) {
    return { rolledOver: false, reason: 'no_session_header' }
  }
  const boundaryMs = mostRecentBoundaryMs(nowMs, policy.at, policy.timezone)
  if (startedAt >= boundaryMs && before.size < (policy.maxBytes ?? DEFAULT_MAX_BYTES)) {
    return { rolledOver: false, reason: 'fresh', startedAt, boundaryMs }
  }

  if (!await registry.reapForMainReset(agent.id)) {
    return { rolledOver: false, reason: 'busy' }
  }
  // Step 2: Atomic archive outside sessions root; refuse overwrite if target exists.
  const stamp = formatArchiveStamp(nowMs)
  const archiveParent = join(agentHomeDir, 'sessions-archive', stamp)
  const archiveTarget = join(archiveParent, 'main')
  await mkdir(archiveParent, { recursive: true })
  try {
    await stat(archiveTarget)
    throw Object.assign(
      new Error(`main-session-reset: archive target already exists: ${archiveTarget}`),
      { code: 'MAIN_SESSION_RESET_ARCHIVE_EXISTS', archiveTarget },
    )
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  const current = await stat(sessionFile, { bigint: true })
  if (before.dev !== current.dev || before.ino !== current.ino) {
    return { rolledOver: false, reason: 'generation_changed' }
  }
  // No JS yield between checking EMPTY and the local directory rename.
  if (registry.lifecycleSlotSnapshot(agent.id).state !== 'EMPTY') {
    return { rolledOver: false, reason: 'busy' }
  }
  renameSync(mainDir, archiveTarget)
  log?.log?.(`main-session-reset: rolled over main for ${agent.id} (${startedAt < boundaryMs ? 'daily' : 'size'}) -> ${archiveTarget}`)
  return { rolledOver: true, archiveTarget, startedAt, boundaryMs }
}
