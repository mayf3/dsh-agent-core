// Appended to the exact helper prefix of B's CORE-1 test in an isolated checkout.
import { createHash } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const [mode, dir, python, consumer] = process.argv.slice(2)
const ledger = new ExecutionLedger({ dir, clock: () => 1_000 })
const recordBoundary = (event, requestId) => {
  appendFileSync(join(dir, 'boundary.jsonl'), JSON.stringify({ event, requestId }) + '\n')
}
async function deliverToFixture({ requestId, agentId, message }) {
  const durable = new ExecutionLedger({ dir }).get(VISIT)
  assert.equal(durable.phase, 'delivery_started')
  assert.equal(durable.attemptId, requestId)
  const envelope = {
    workflowInstanceId: durable.workflowInstanceId, nodeVisitId: durable.nodeVisitId,
    dispatchIntentId: durable.dispatchIntentId, ownerPrincipalId: durable.ownerPrincipalId,
    attemptId: durable.attemptId, requestId, generation: durable.generation,
    recipient: agentId, payloadSha256: createHash('sha256').update(message).digest('hex'),
  }
  assert.ok(Object.values(envelope).every(x => x !== undefined))
  writeFileSync(join(dir, 'envelope.json'), JSON.stringify(envelope), { flag: 'wx' })
  const child = spawnSync(python, [consumer, mode, dir], { encoding: 'utf8', timeout: 20000 })
  if (mode !== 'ack-control') {
    assert.equal(child.signal, 'SIGKILL', child.stderr || String(child.error || child.status))
    process.kill(process.pid, 'SIGKILL') // no response returns to the real sender
  }
  assert.equal(child.status, 0, child.stderr)
  const ack = JSON.parse(child.stdout)
  assert.deepEqual(ack.custody, envelope)
  return { ok: true, sessionId: 'main', reconciliationHandle: 'turn:fixture', messageId: 'fixture-ack' }
}
const sender = engineFor(ledger, async request => {
  recordBoundary('invoke', request.requestId)
  const result = await deliverToFixture(request)
  recordBoundary('custody_ack_return', request.requestId)
  return result
})
const result = await sender.admitDueIntent(dueIntent())
assert.equal(mode, 'ack-control')
assert.equal(result.action, 'admitted')
