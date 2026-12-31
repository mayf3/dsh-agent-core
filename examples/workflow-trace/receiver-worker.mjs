/** Dedicated private recipient. No sockets, command execution, files,
 * callbacks from callers or general signature facility. */
import { Socket } from 'node:net'
import { createInterface } from 'node:readline'
import { createTrust, createSigner } from '../../packages/broker/src/capabilities/workflow/trace-wire/trust.js'
import { check, fields, hash, same, parse, encode } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { createRecipient } from '../../packages/execution-history/src/workflow-trace-reader/recipient.js'

const peer = new Socket({fd:3,readable:true,writable:true})
const parent = process.ppid
const signer = createSigner('RECEIPT')
const send = row => peer.write(Buffer.concat([encode(row), Buffer.from('\n')]))
let active = true
let rejected = false
let recipient
send({publicKey:signer.publicKey, pid:process.pid})
try {
  for await (const line of createInterface({input:peer,crlfDelay:Infinity})) {
    const request = parse(Buffer.from(line),2 * 1024 * 1024)
    check(process.ppid === parent && active)
    if (request.op === 'close') {
      fields(request,'op')
      active = false
      recipient?.stop()
      send({closed:true})
      break
    }
    check(!rejected)
    if (!recipient) {
      const {binding,keys} = fields(request,'op binding keys')
      check(request.op === 'install' && binding.record.parentPid === parent && binding.record.receiver.pid === process.pid)
      check(same(binding.record.receiver.key,signer.publicKey) && same(keys.receiver.RECEIPT,signer.publicKey) &&
        hash(keys) === binding.permits.keys && hash(binding.record) === binding.permits.record)
      const { tenantId,environmentId,runId,createdAt,expiresAt } = binding.record
      const trust = createTrust({tenantId,environmentId,generation:runId,keys,notBefore:Number(createdAt),
        expiresAt:Number(expiresAt),active:() => active && process.ppid === parent })
      recipient = createRecipient({ binding,trust,signer })
      send({installed:hash(binding)})
      continue
    }
    check(request.op === 'accept')
    fields(request,'op envelope deadline')
    try {
      const { deadline } = request
      check(Number.isSafeInteger(deadline) && Date.now() < deadline,'SNAPSHOT_EXPIRED')
      const result = recipient.accept(request.envelope,deadline)
      check(Date.now() < deadline,'SNAPSHOT_EXPIRED')
      send(result)
    } catch (error) {
      const where = (error?.stack ?? '').split('\n').slice(1).map(line =>
        line.match(/\/([\w-]+\.m?js:\d+):\d+\)?$/)?.[1]).filter(Boolean).slice(0,5)
      if (error?.code === 'INTERRUPTED' && error.stack?.includes('at requireEndOfPartitions (')) where.push('PENDING_PARTITION')
      rejected = true
      recipient.stop()
      send({rejected:true,where:['RECIPIENT_REFUSED',...where]})
    }
  }
} catch (error) {
  // Only code coordinates inside this isolated process are available to
  // the test controller. Never forward errors, identifiers or bodies.
  const where = (error.stack ?? '').split('\n').slice(1).map(line =>
    line.match(/\/([\w-]+\.m?js:\d+):\d+\)?$/)?.[1]).filter(Boolean).slice(0,5)
  send({rejected:true,where})
  process.exitCode = 1
} finally {
  active = false
  recipient?.stop()
  peer.end()
}
