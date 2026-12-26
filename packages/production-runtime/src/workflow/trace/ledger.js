import { randomUUID } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { ExecutionLedger } from '../../../../workflow-execution/src/ledger.js'
import { check, hashBytes } from '../../../../execution-history/src/workflow-trace-source/wire.js'
import { sync } from '../../../../execution-history/src/workflow-trace-source/storage.js'

function coordinates(event) {
  const native = { eventType: event.kind }
  for (const field of ['attemptId', 'nodeVisitId', 'dispatchIntentId', 'agentId', 'ownerPrincipalId',
    'requestId', 'messageId', 'reconciliationHandle', 'sessionId']) {
    if (event[field] !== undefined) native[field] = event[field]
  }
  if (event.kind === 'attempt_planned' || Object.hasOwn(event, 'generation')) {
    native.generation = String(event.generation ?? 1)
  }
  return native
}

/** An extra write-ahead obligation, not a second owner of the WEC WAL.
 * The original lock, fsync, replay and reconciliation all remain in WEC.
 * An interrupted reservation cannot license a re-send or a terminal cut. */
export function protectedLedger({ journal, dir }) {
  const ledger = new ExecutionLedger({ dir, io: {
    appendFileSync(path, line) {
      check(ledger.eventsFile === path && line.endsWith('\n'))
      const event = JSON.parse(line)
      const bytes = Buffer.from(line)
      const id = randomUUID()
      check(event.workflowInstanceId === journal.root()[2])
      const starting = ['attempt_planned','delivery_started'].includes(event.kind)
      if (starting) journal.requireStart()
      journal.append({ type: 'WAL_READY', id, digest: hashBytes(bytes), nodeVisitId: event.nodeVisitId,
        attemptId: event.attemptId ?? null })
      if (starting) journal.requireStart()
      appendFileSync(path, bytes, { mode: 0o600, flush: true })
      sync(dir)
      const eventKey = journal.event({ kind: 'EXECUTION', stage: 'LEDGER',
        native: { ...coordinates(event), recordId: id }, materials: [{ stage: 'LEDGER', bytes }] })
      journal.append({ type: 'WAL_COMMIT', id, eventKey })
    },
  } })
  function inventory() {
    const raw = readFileSync(ledger.eventsFile)
    check(raw.length > 0 && raw.at(-1) === 10 && raw.length <= 32 * 1024 * 1024)
    const lines = []
    for (let offset = 0; offset < raw.length;) {
      const end = raw.indexOf(10, offset)
      check(end > offset)
      lines.push(hashBytes(raw.subarray(offset, end + 1)))
      offset = end + 1
    }
    return { lines, digest: hashBytes(raw) }
  }
  return { ledger, inventory }
}
