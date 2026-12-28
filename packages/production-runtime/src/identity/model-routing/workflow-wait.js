import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const metadata = path => lstatSync(path, { throwIfNoEntry: false })

function check(ok) {
  if (!ok) throw new Error('workflow model wait evidence unavailable')
}

function read(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    check(s.isFile() && s.uid === process.getuid() && (s.mode & 0o777) === 0o600 && s.size <= 4096)
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally { closeSync(fd) }
}

function sync(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function ensure(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const s = metadata(dir)
  check(s.isDirectory() && s.uid === process.getuid() && (s.mode & 0o077) === 0)
  sync(dirname(dir))
}

// Immutable incident: no overwriting or re-opening after recovery. Advisory
// wait: atomically replace the old observation for this exact obligation.
function publish(file, data, exclusive = false) {
  const dir = dirname(file)
  ensure(dir)
  const temp = file + '.' + randomUUID()
  try {
    const fd = openSync(temp, 'wx', 0o600)
    try { writeFileSync(fd, JSON.stringify(data) + '\n'); fsyncSync(fd) }
    finally { closeSync(fd) }
    if (!exclusive) renameSync(temp, file)
    else {
      try { linkSync(temp, file) }
      catch (e) {
        if (e.code !== 'EEXIST') throw e
        check(JSON.stringify(read(file)) === JSON.stringify(data))
        sync(dir)
        return false
      }
    }
    sync(dir)
    return true
  } finally { rmSync(temp, { force: true }) }
}

function alert(controlDir, generationId, log) {
  const fact = { provider: 'openai-codex', reason: 'OPENAI_CODEX_REAUTH_REQUIRED', generationId }
  const file = join(controlDir, 'workflow-model-incidents', digest(fact) + '.json')
  if (metadata(file)) {
    check(JSON.stringify(read(file)) === JSON.stringify(fact))
    return
  }
  if (publish(file, fact, true)) {
    log?.warn?.('OPENAI_CODEX_REAUTH_REQUIRED REFRESH_OUTCOME=UNKNOWN AUTO_REFRESH_RETRY=FORBIDDEN OLD_REFRESH_TOKEN_REUSE=FORBIDDEN')
  }
}

// Svc still owns the due intent. These records are local diagnostics and
// recheck deadlines. They cannot authorize a run, clear a provider intent,
// deliver a message, or acknowledge transfer of a business responsibility.
export function recordModelWait({ layout, intent, observation, now, log }) {
  const { workflowInstanceId, nodeVisitId, dispatchIntentId, ownerPrincipalId } = intent
  const scope = { workflowInstanceId, nodeVisitId, dispatchIntentId, ownerPrincipalId }
  check(Object.values(scope).every(x => typeof x === 'string' && x.length > 0 && x.length <= 128))
  const dir = join(layout.workflowExecutionDir, 'model-waits')
  const file = join(dir, digest(scope) + '.json')
  const parent = metadata(dir)
  if (parent) check(parent.isDirectory() && parent.uid === process.getuid() && (parent.mode & 0o077) === 0)
  const old = metadata(file) && read(file)
  if (old) check(JSON.stringify(old.scope) === JSON.stringify(scope) && Number.isSafeInteger(old.nextCheckAt))
  const { reason, generationId } = observation
  if (!reason) {
    if (old) { rmSync(file, { force: true }); sync(dir) }
    return { ready: true }
  }
  const previous = old && old.reason === reason && old.generationId === generationId
  const nextCheckAt = previous && old.nextCheckAt > now ? old.nextCheckAt : now + 300_000
  if (!previous || old.nextCheckAt !== nextCheckAt) {
    publish(file, { scope, reason, generationId, checkedAt: now, nextCheckAt })
  }
  if (generationId) alert(layout.controlDir, generationId, log)
  return { ready: false, reason, nextCheckAt }
}
