import { join } from 'node:path'
import { Agent, request } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createPrivate, localWatermark } from '../../packages/production-runtime/src/workflow/trace-source/storage.js'
import { createJournal, observeJournal } from '../../packages/production-runtime/src/workflow/trace-source/journal.js'
import { executionAuthority } from '../../packages/production-runtime/src/workflow/trace-source/admission.js'
import { createSigner } from '../../packages/broker/src/capabilities/workflow/trace-wire/trust.js'
import { check, hashBytes, hash, encode, parse, TraceError, uuid } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { deadline, launch, tell, mailbox, cleanPath, connected } from './lab.mjs'

const exposed = ['reader', 'source', 'creator', 'assignee', 'scheduler', 'assignee2']
const CREATE = '/internal/v1/workflow-instances'
export const DUE = '/internal/v1/dispatch-intents/ready?limit=100'

function forService({ clients, ...endpoints }, count) {
  const values = {}
  for (const name of count === 5 ? [...exposed,'assignee3','assignee4','assignee5'] : exposed) {
    if (name === 'assignee2' && count === 1) continue
    const { agentId, principalId, clientId } = clients[name]
    values[name] = { agentId, principalId, clientId }
  }
  for (const name of ['forum', 'kick', 'admission']) values[name] = clients[name]
  return { ...endpoints, clients: values }
}

/** No public listener and no DNS lookup. The one inherited descriptor is
 * the only connection this dedicated HTTP/1.1 agent can ever create. */
function privateHttp(socket) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 })
  let connected = false
  agent.createConnection = () => {
    check(!connected && !socket.destroyed, 'INTERRUPTED')
    connected = true
    return socket
  }
  const send = (method, path, headers, body, signal) => new Promise((resolve, reject) => {
    check(/^\/internal\/(?:v1|wti\/v1)\/[a-zA-Z0-9_/?=-]+$/.test(path))
    check(['GET', 'POST'].includes(method))
    const values = { Host: 'svc.private', ...headers }
    if (method === 'POST') Object.assign(values, { 'Content-Type': 'application/json', 'Content-Length': body.length })
    else check(!body.length)
    const req = request({ method, path, agent, headers: values, hostname: 'svc.private',
      signal: signal ?? AbortSignal.timeout(20_000) }, res => {
      const data = []
      let size = 0
      res.on('data', chunk => {
        size += chunk.length
        if (size > 2_097_152) res.destroy(new TraceError('RESOURCE_LIMIT'))
        else data.push(chunk)
      })
      res.on('error', reject)
      res.on('end', () => {
        if (!res.complete || size !== Number(res.headers['content-length']) || res.headers['cache-control'] !== 'no-store') {
          return reject(new TraceError('INTERRUPTED'))
        }
        resolve({ status: res.statusCode, body: Buffer.concat(data) })
      })
    })
    req.on('error', reject)
    if (method === 'POST') req.end(body)
    else req.end()
  })
  return { send, close: () => agent.destroy() }
}

export function registerCore(lab, identity) {
  const epoch = randomUUID()
  const authority = executionAuthority()
  const dir = createPrivate(join(lab.dir, 'journal'))
  const control = createPrivate(join(lab.dir, 'watermark'))
  const watermark = localWatermark(control, epoch)
  const signers = Object.fromEntries(['REQUEST', 'HANDOFF', 'RESPONSE', 'SEAL', 'CANDIDATE']
    .map(name => [name, createSigner(name)]))
  const coreKeys = { REQUEST: signers.REQUEST.publicKey, HANDOFF: signers.HANDOFF.publicKey }
  const registered = new Set([ 'creator', 'scheduler', ...identity.assignees ]
    .map(name => identity.state.clients[name].principalId))
  const secrets = Object.values(identity.state.clients).map(c => c.secret)
  let on = true
  const journal = createJournal({
    requireStart: authority.requireStart,
    ...lab.context, epoch, dir, streamId: randomUUID(), version: 'wti1-core-v1', capacity: 512 * 1024 * 1024,
    expiresAt: Date.now() + 3_600_000, current: checkEpoch => checkEpoch === epoch && on, watermark,
    signer: signers.HANDOFF,
    routes(recipient, route, actor) {
      if (!registered.has(actor)) return false
      if (recipient === 'harness') return route === 'session/prompt'
      return recipient === 'svc' && (route === 'POST ' + CREATE || route === 'GET ' + DUE ||
        route === 'GET /internal/v1/dispatch-intents?limit=100' ||
        /^GET \/internal\/v1\/workflow-instances\/[0-9a-f-]{36}(\/owner-obligation)?$/.test(route) ||
        /^POST \/internal\/v1\/workflow-instances\/[0-9a-f-]{36}\/transitions$/.test(route))
    },
    admitBytes({ bytes }) {
      const text = bytes.toString('utf8')
      return !secrets.some(secret => text.includes(secret)) &&
        !/Bearer [a-zA-Z0-9._-]{12,}|-----BEGIN .*PRIVATE KEY-----|"(__?secret|client_secret|access_token|reasoning_content|authorization|private_key)"\s*:/i.test(text)
    },
  })
  lab.add(() => { on = false; journal.close() })
  return { signers, journal, coreKeys, authority, observe: () => observeJournal(dir, watermark.read(), control),
    stop: () => { on = false; journal.close() } }
}

export async function startService({ lab, identity, directory, core, cwd, count = 2, profile, transportCase, onBootFailure }) {
  const executable = join(cwd, 'target/debug/wti-svc-isolated')
  const build = hashBytes(readFileSync(executable))
  const { child, result, alive } = launch(lab, {
    cwd, executable, args: ['--isolated-pg16'], stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: { PATH: cleanPath },
  })
  const diagnostics = []
  child.stderr.on('data', chunk => {
    for (const line of chunk.toString().split('\n')) {
      if (/^wti [a-z_]+ (rejected [0-9]{1,2}|column|absent|database SQLSTATE [A-Z0-9]{5})$/.test(line)) diagnostics.push(line)
    }
  })
  const stream = child.stdio[3]
  const available = connected(alive,{duplex:[stream,child.stdio[4]]})
  const next = mailbox(stream)
  const ipc = privateHttp(child.stdio[4])
  check(transportCase === undefined || (transportCase === 'FirstTransition' && count === 2))
  check([1,2,5].includes(count) && (count === 5) === (identity.assignees.length === 5))
  const fixture = profile ? 'AuthorReview' : count === 5 ? 'SerialFive' : undefined
  check(!profile || (count === 2 && !transportCase && ['AuthorReview','AuthorReturn'].includes(profile)))
  tell(stream, { ...(fixture ? {fixture} : {}), ...(transportCase ? {transportCase} : {}), op: 'boot', parentPid: process.pid, ...lab.context, ...forService(identity.state, count),
    coreOrigin: directory.origin, coreCaFile: directory.caFile, coreKeys: core.coreKeys })
  const ready = await next(65_000)
  if (ready.op !== 'ready' || !ready.ok) onBootFailure?.({svcStages:diagnostics.slice(0,3)})
  check(ready.op === 'ready' && ready.ok, 'SVC_STARTUP')
  const control = async op => {
    tell(stream, { op })
    const reply = await next()
    check(reply.op === op && reply.ok, 'SVC_CONTROL')
    return reply
  }
  lab.add(async () => {
    try {
      check(alive(), 'CLEANUP_UNPROVEN')
      await control('stop')
      check(await deadline(result, 20_000) === 0, 'CLEANUP_UNPROVEN')
    } finally { ipc.close() }
  })
  check(build === hashBytes(readFileSync(executable)))
  check(ready.transitionDefinitionIds.length === (fixture ? 11 : count) && ready.executionClass === 'BUSINESS')
  check(ready.fixture === fixture)
  const witness = []
  const { clients } = identity.state
  async function invoke({ name, method, path, raw, token, idempotencyKey, operationId, native, signal }) {
    const actor = clients[name]
    const reservation = core.journal.reserve({ recipient: 'svc', routeId: method + ' ' + path,
      operationId: operationId ?? randomUUID(), actorPrincipalId: actor.principalId, bytes: raw, native })
    const { handoff, bytes } = reservation.start()
    const headers = { Authorization: 'Bearer ' + token, 'x-wti-handoff': encode(handoff).toString('base64url') }
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
    let reply
    try {
      core.journal.requireStart()
      if (fixture && method === 'POST' && path === CREATE) {
        const {launchId,operationId,expiresAt,routeId} = handoff.body
        const inputDigest = hashBytes(bytes)
        const handoffDigest = hash(handoff)
        check(name === 'creator' && !witness.length && uuid(idempotencyKey) && handoff.body.inputDigest === inputDigest)
        const bindingDigest = hash([handoffDigest,inputDigest,actor.principalId,actor.clientId,routeId,idempotencyKey,'application/json'])
        tell(stream,{op:'pin',launchId,operationId,expiresAt,definitionDigest:ready.definitionDigest,
          inputDigest,handoffDigest,bindingDigest})
        const ack = await next()
        check(ack.op === 'pin' && ack.ok === true,'UNFENCED_ROUTE')
        core.journal.requireStart()
      }
      reply = await ipc.send(method, path, headers, bytes, signal)
    }
    catch (error) { reservation.unknown(); throw error }
    witness.push({ launchId: reservation.launchId, request: hashBytes(bytes), status: reply.status, response: hashBytes(reply.body) })
    if (method === 'POST' && path === CREATE && reply.status >= 200 && reply.status < 300 && !core.journal.root()) {
      core.journal.bind(reservation.launchId, uuid(JSON.parse(reply.body).workflowInstanceId))
    }
    reservation.settle({ outcome: reply.status < 400 ? 'RECEIVED' : 'REFUSED', statusCode: reply.status, response: reply.body })
    return reply
  }
  const call = async (name, path, body, extra = {}) => {
    core.journal.requireStart()
    const method = body === undefined ? 'GET' : 'POST'
    const scope = method === 'POST' ? 'workflow.execute' : 'workflow.read'
    const token = await identity.issue(name, 'svc-workflow', scope)
    const response = await invoke({ name, method, path, token,
      raw: Buffer.from(body === undefined ? '' : JSON.stringify(body)),
      idempotencyKey: body === undefined ? undefined : randomUUID(), ...extra })
    return { status: response.status, body: JSON.parse(response.body) }
  }
  async function create() {
    core.journal.requireStart()
    const { domainId, definitionVersionId, executionClass } = ready
    const input = { domainId, definitionVersionId, executionClass, metadata: {}, contextPayload: { title: 'wti' } }
    core.journal.event({ kind: 'ORIGIN', stage: 'ACCEPTED', native: {
      actorPrincipalId: clients.creator.principalId, entryId: lab.id }, materials: [{ stage: 'ORIGINAL', bytes: input }] })
    return call('creator', CREATE, input)
  }
  let sourceToken
  let tokenUntil = 0
  const sendProof = async signed => {
    if (!sourceToken || Date.now() >= tokenUntil) {
      tokenUntil = Date.now() + 480_000
      sourceToken = await identity.issue('source', 'svc-workflow', 'workflow.read')
    }
    const reply = await ipc.send('POST', '/internal/wti/v1/' + signed.body.action,
      { Authorization: 'Bearer ' + sourceToken }, encode(signed))
    check(reply.status === 200, 'NOT_FOUND_OR_DENIED')
    return parse(reply.body)
  }
  return { transportCase, ready, alive, available, invoke, create, call, sendProof, control, build, witness, diagnostics, pid: child.pid }
}
