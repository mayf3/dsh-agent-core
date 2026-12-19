import { once } from 'node:events'
import { requireFact } from './packet.js'
import { mountOfficial } from './provider.js'
import { prepareInquiry } from './runtime.js'
import { createTransport } from './transport.js'

// Private stdio protocol. The trusted sender encodes each line once with
// JSON.stringify. Refuse duplicates, alternate encodings or trailing commands.
function parse(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  const data = JSON.parse(text)
  requireFact(data && typeof data === 'object' && !Array.isArray(data) && JSON.stringify(data) === text)
  return data
}

async function write(value) {
  if (!process.stdout.write(JSON.stringify(value) + '\n')) await once(process.stdout, 'drain')
}

async function child() {
  requireFact(process.argv.length === 2 && !process.env.NODE_OPTIONS && process.permission
    && process.execArgv.includes('--permission')
    && process.execArgv.every(arg => arg === '--permission' || arg === '--allow-net'
      || arg.startsWith('--allow-fs-read=')))
  // Only in this dedicated process, before loading the model plugin. Disable
  // every transport until DSH has acknowledged policy and validated its input.
  const transport = createTransport(globalThis.fetch)
  Object.defineProperty(globalThis, 'fetch', { value: transport.fetch, writable: false, configurable: false })
  Object.defineProperty(globalThis, 'WebSocket', { value: undefined, writable: false, configurable: false })
  let pending = Buffer.alloc(0)
  let inquiry, packet, reply
  try {
    for await (const chunk of process.stdin) {
      pending = Buffer.concat([pending, chunk])
      requireFact(pending.length <= (inquiry ? 6 * 65_536 + 128 : 4096))
      const newline = pending.indexOf(10)
      if (newline < 0) continue
      requireFact(newline === pending.length - 1 && !packet)
      const data = parse(pending.subarray(0, newline))
      pending = Buffer.alloc(0)
      if (!inquiry) {
        inquiry = await prepareInquiry(data, {
          harnessRoot: process.env.DSH_HARNESS_ROOT, agentId: process.env.DSH_AGENT_ID,
          workspace: process.cwd(), mount: mountOfficial, transport,
        })
        await write({ nativeToolPolicy: inquiry.ack })
      } else {
        requireFact(Object.keys(data).length === 1 && Object.hasOwn(data, 'message'))
        packet = data
      }
    }
    requireFact(inquiry && packet && pending.length === 0)
    reply = await inquiry.run(packet.message)
  } finally {
    await inquiry?.dispose()
  }
  await write(reply)
}

child().catch(() => { process.exitCode = 1 })
