import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { check, encode, hash, same, uuid, SOURCES } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { coreRoot,launch,mailbox,deadline,connected } from './lab.mjs'

export async function startReceiver(lab) {
  const node = realpathSync(process.execPath)
  const policy = [
    '(version 1) (allow default) (deny network*) (deny process-exec)',
    '(allow process-exec (literal ' + JSON.stringify(node) + '))',
    '(deny file-write*) (allow file-write* (literal "/dev/null"))',
    '(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp")' +
      ' (subpath "/private/var/folders") (subpath "/private/var/root"))',
    '(allow file-read-data (subpath ' + JSON.stringify(coreRoot) + '))',
  ].join(' ')
  const {child,alive,result} = launch(lab,{cwd:coreRoot,executable:'/usr/bin/sandbox-exec',
    args:['-p',policy,node,join(coreRoot,'examples/workflow-trace/receiver-worker.mjs')],
    stdio:['ignore','ignore','ignore','pipe']})
  const fd = child.stdio[3]
  const available = connected(alive,{duplex:[fd]})
  const next = mailbox(fd)
  const { publicKey, pid } = await next(15_000)
  check(pid === child.pid)
  let ready = false
  let closed = false
  let pending = null
  const diagnostics = []
  const submissionCounts = []
  const checks = []
  function issue(row,beforeWrite) {
    check(!closed && !pending && alive() && fd.writable && !fd.destroyed,'INTERRUPTED')
    const data = encode(row)
    check(data.length <= 2 * 1024 * 1024,'RESOURCE_LIMIT')
    const frame = Buffer.concat([data,Buffer.from('\n')])
    check(available() && !pending,'INTERRUPTED')
    if (beforeWrite) beforeWrite()
    fd.write(frame)
  }
  async function install({ keys, record, permits, installed }) {
    check(!ready)
    const binding = { record, permits, installed:Object.fromEntries(SOURCES.map(id => {
      const {domainId,catalog,checkpointDigest} = installed[id]
      return [id,{domainId,catalog,checkpointDigest}]
    })) }
    issue({op:'install',binding,keys})
    check((await next()).installed === hash(binding),'UNFENCED_ROUTE')
    ready = true
  }
  function accept(envelope,deadline,beforeWrite) {
    check(ready && Number.isSafeInteger(deadline) && typeof beforeWrite === 'function')
    const releaseId = uuid(envelope.releaseId)
    issue({op:'accept',envelope,deadline},() => {
      // Refuse near-expiry frames before the final synchronous policy check.
      // The recipient independently rejects late reads, including IPC backlog.
      check(Date.now()+50 < deadline,'SNAPSHOT_EXPIRED')
      beforeWrite()
    })
    pending = releaseId
    return releaseId
  }
  async function confirm(releaseId) {
    check(pending && releaseId === pending)
    try {
      const reply = await next(12_000)
      if (reply.rejected) {
        diagnostics.push(reply.where)
        check(false,'RECIPIENT_REJECTED')
      }
      if (reply.receipt) {
        submissionCounts.push(reply.counts.submissionTraces)
        if (reply.counts.checked) checks.push(reply.counts.checked)
      }
      return reply
    } finally { pending = null }
  }
  async function close() {
    if (closed) return
    ready = false
    if (alive() && !pending) {
      issue({op:'close'})
      check(same(await next(5_000),{closed:true}))
    }
    fd.end()
    const code = await deadline(result,10_000)
    closed = true
    check(!alive() && code === 0 && !pending,'RECEIVER_STOP')
  }
  lab.add(close)
  return {pid,publicKey,install,accept,confirm,alive,available,close,diagnostics,checks:() => structuredClone(checks),submissionCounts:() => [...submissionCounts],inFlight:() => Number(!!pending)}
}
