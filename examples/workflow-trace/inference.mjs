/** Dedicated synthetic-workload endpoint. No account, remote API, shared socket or prompt logging. */
import { randomUUID, createHash } from 'node:crypto'
import { createReadStream, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { serveTLS, launch, deadline } from './lab.mjs'
import { schedule,replyClass } from './fault-evidence.mjs'
import { check, hashBytes } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'

async function fileDigest(path) {
  check(statSync(path).isFile() && path === realpathSync(path))
  const h = createHash('sha256')
  for await (const chunk of createReadStream(path)) h.update(chunk)
  return h.digest('hex')
}

async function bytes(stream, max) {
  let count = 0
  const chunks = []
  for await (const chunk of stream) {
    count += chunk.length
    check(count <= max, 'RESOURCE_LIMIT')
    chunks.push(chunk)
  }
  check(stream.complete)
  return Buffer.concat(chunks)
}

function local(socketPath, body) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, method: body ? 'POST' : 'GET', path: body ? '/v1/chat/completions' : '/health',
      headers: body ? { 'content-type': 'application/json', 'content-length': body.length } : {},
      signal: AbortSignal.timeout(body ? 85_000 : 1_000), agent: false,
    }, response => {
      bytes(response, 16 * 1024 * 1024).then(data =>
        resolve({ status: response.statusCode, type: response.headers['content-type'], data }), reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

export async function startInference({ lab, weights, weightsDigest, executable, model = 'wti-local-qwen',
  failures = [1], exhaust = false, beforeExhaustion, retryDelayMs, tasks = 2 }) {
  const attempts = schedule(failures,exhaust,retryDelayMs,tasks)
  const replies = []
  const rejected = []
  // Bounded metadata for a synthetic provider refusal. Never retain the SSE,
  // transcript, generated parameters, business IDs or error object here.
  function classify(data) {
    const result = {ended:false,tool:false,text:false,finish:'OTHER',json:false}
    let args = ''
    try {
      for (const line of data.toString('utf8').split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue
        const token = line.slice(5).trim()
        if (token === '[DONE]') { result.ended = true; continue }
        for (const c of JSON.parse(token).choices) {
          if (['tool_calls','length','stop'].includes(c.finish_reason)) result.finish = c.finish_reason
          if (c.delta?.content) result.text = true
          for (const part of c.delta?.tool_calls ?? []) { result.tool = true; args += part.function?.arguments ?? '' }
        }
      }
      result.bytes = Buffer.byteLength(args)
      result.left = args.split('{').length-1
      result.right = args.split('}').length-1
      result.quoted = args.split('"').length-1
      if (args) { JSON.parse(args); result.json = true }
    } catch { /* indicators only */ }
    return result
  }
  check(await fileDigest(weights) === weightsDigest, 'UNFENCED_ROUTE')
  const runtimeDigest = await fileDigest(executable)
  const socket = join(lab.dir, 'inference.sock')
  check(Buffer.byteLength(socket) < 100)
  const args = ['--model', weights, '--host', socket, '--alias', model, '--offline', '--no-webui',
    '--parallel', '1', '--ctx-size', '8192', '--threads', '4', '--jinja', '--reasoning', 'off',
    '--temp', '0', '--predict', '384', '--seed', '123', '--no-warmup', '--log-disable']
  const policy = '(version 1) (allow default) (deny network*)' +
    ' (allow network* (local unix-socket) (remote unix-socket))' +
    ' (deny file-write*) (allow file-write* (subpath ' + JSON.stringify(lab.dir) + ') (literal "/dev/null"))' +
    ' (deny process-fork)'
  const { child, alive, result } = launch(lab, { cwd: lab.dir, executable: '/usr/bin/sandbox-exec',
    args: ['-p', policy, executable, ...args], stdio: ['ignore', 'ignore', 'ignore'] })
  let stopped = false
  const stop = async () => {
    if (stopped) return
    if (alive()) child.kill('SIGTERM')
    await deadline(result)
    check(!alive())
    stopped = true
  }
  lab.add(stop)
  const end = Date.now() + 55_000
  while (true) {
    check(alive() && Date.now() < end, 'MODEL_STARTUP')
    const reply = await local(socket).catch(() => null)
    if (reply?.status === 200) break
    await delay(100)
  }
  check(statSync(socket).isSocket() && statSync(socket).uid === process.getuid())
  const modelKey = randomUUID()
  const calls = []
  let permit
  let busy = false
  let failed = false
  const listener = await serveTLS(lab, 'inference', async (req, res) => {
    if (!alive() || busy || failed || req.url !== '/v1/chat/completions' || req.method !== 'POST' ||
        req.headers.authorization !== 'Bearer ' + modelKey || calls.length >= attempts.length) {
      failed = true
      res.writeHead(403)
      return res.end()
    }
    busy = true
    try {
      check(permit,'UNFENCED_ROUTE')
      permit()
      const body = await bytes(req, 1024 * 1024)
      check(body.length === Number(req.headers['content-length']) && !body.includes(Buffer.from(modelKey)))
      const doc = JSON.parse(body)
      check(doc.model === model && doc.stream === true && doc.thinking?.type === 'disabled' &&
        doc.tools?.length === 1 && doc.tools[0].function?.name === 'workflow_execute')
      const row = { request: hashBytes(body), inputLength: String(body.length) }
      calls.push(row)
      const fault = attempts[calls.length - 1] === 503
      if (exhaust && calls.length === attempts.length - 1 && beforeExhaustion) await beforeExhaustion()
      permit()
      const { data, type, status } = fault
        ? { status: 503, type: 'application/json', data: Buffer.from('{"error":{"message":"retry once"}}') }
        : await local(socket, body)
      check(fault || (status === 200 && type.startsWith('text/event-stream')), 'MODEL_REPLY')
      const diagnosis = fault ? 'FAULT_503' : replyClass(doc,data)
      replies.push(diagnosis)
      if (diagnosis === 'UNCLASSIFIED') rejected.push(classify(data))
      Object.assign(row, { response: hashBytes(data), outputLength: String(data.length), status: String(status) })
      res.writeHead(status, { 'Content-Type': type, 'Content-Length': data.length })
      res.end(data)
    } catch (error) { failed = true; throw error }
    finally { busy = false }
  })
  return {
    credentials: { model, modelCaFile: listener.caFile, modelKey, baseURL: listener.origin + '/v1' },
    build: { weightsDigest, runtimeDigest, ...(tasks > 2 ? {tasks} : {}), caDigest: listener.caDigest, route: listener.origin + '/v1', model, failures, exhaust,
      ...(retryDelayMs ? { retryDelayMs } : {}) },
    install(checkStart) {
      check(!permit && !busy && !failed && !calls.length && typeof checkStart === 'function')
      permit = checkStart
    },
    observe() { return { calls: structuredClone(calls), failed, busy } },
    diagnostics() { return {requests:calls.length,replies:[...replies],rejected,failed,busy} },
    async drain() {
      check(alive() && !busy && !failed && calls.length === attempts.length)
      await stop()
      return structuredClone(calls)
    },
    alive,
  }
}
