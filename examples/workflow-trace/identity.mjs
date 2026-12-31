import { createPublicKey, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSigner } from '../../packages/broker/src/capabilities/workflow/trace-wire/trust.js'
import { check, string, uuid, canonical, hash, TraceError } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { publish } from '../../packages/production-runtime/src/workflow/trace-source/storage.js'
import { reserveResolution } from '../../packages/production-runtime/src/workflow/trace-source/resolution.js'
import { requestAccessToken } from '../../packages/broker/src/transport/token.js'
import { createWorkflowAdmissionHandler } from '../../packages/product-api/src/workflow-admission.js'
import { AgentDefinition } from '../../packages/agent-definition/src/definition.js'
import { createAgentPrincipalResolutionAccess } from '../../packages/agent-identity-capabilities/src/agent-principal-resolution.js'
import { launch, deadline, mailbox, tell, privateOrigin, serveTLS, tlsFetch, revision, connected } from './lab.mjs'

export async function startIdentity(lab, cwd, five = false) {
  const source = revision(cwd)
  const controller = createSigner('FENCE')
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: controller.publicKey.key }, format: 'jwk' })
    .export({ type: 'spki', format: 'pem' })
  const { child, result, alive } = launch(lab, {
    cwd, executable: process.execPath, args: ['--import', 'tsx', 'tests/isolated/workflow-trace-auth-v1.ts'],
    stdio: ['pipe', 'ignore', 'ignore', 'pipe', 'pipe'],
  })
  const handshake = mailbox(child.stdio[3])
  // fd 3 is deliberately closed after the one-time bootstrap.
  const available = connected(alive,{write:[child.stdin],read:[child.stdio[4]]})
  const listen = mailbox(child.stdio[4])
  const { tenantId, environmentId } = lab.context
  const control = value => tell(child.stdin, value)
  control({ pgLab:'docker-private',...(five ? {profile:'podcast-five'} : {}), op: 'start', tenantId, environmentId, signerKeyId: controller.publicKey.id, publicKey, resolver: true })
  const ready = await listen()
  check(ready.event === 'ready' && ready.pid === child.pid && ready.source === source, 'AUTH_UNAVAILABLE')
  const state = await handshake()
  lab.add(async () => {
    if (alive()) control({ op: 'stop' })
    const stopped = await listen(20_000)
    check(stopped.event === 'stopped' && stopped.clean && await deadline(result, 15_000) === 0, 'CLEANUP_UNPROVEN')
  })
  const { origin, issuer, clients, jwksUrl, caFile, directoryOrigin } = state
  check(issuer === 'auth-service' && jwksUrl === privateOrigin(origin) + '/.well-known/jwks.json')
  check(privateOrigin(directoryOrigin) !== origin && ready.caFingerprint === hash(readFileSync(caFile, 'utf8')))
  check(ready.runtimeDigest === 'ac2bc8c45ef4ef01eaa319da139133ef2ce7e1f503c931c43243eb4a6db3bd9d')
  const set = Object.values(clients)
  const expected = five ? 14 : 11
  check(set.length === expected && new Set(set.map(c => string(c.clientId))).size === expected &&
    new Set(set.map(c => uuid(c.principalId))).size === (five ? 12 : 9) && new Set(set.map(c => string(c.secret))).size === expected)
  check(clients.reader.agentId === clients.source.agentId && clients.reader.principalId === clients.source.principalId)
  const assignees = five ? ['assignee','assignee2','assignee3','assignee4','assignee5'] : ['assignee','assignee2']
  check(assignees.every(name => clients[name]?.agentId && clients[name].principalId))
  const fetchImpl = tlsFetch(origin, caFile, ['/oauth/token', '/.well-known/jwks.json'])
  const credential = name => ({ clientId: clients[name].clientId, clientSecret: clients[name].secret })
  const issue = async (name, resource, scope) => {
    const result = await requestAccessToken({
      credential: credential(name), authServiceOrigin: origin, resource, scope, fetchImpl,
    })
    return result.accessToken
  }

  async function revoke(stop) {
    const closed = await stop()
    check(closed.processes.length > 0 && closed.processes.every(p => p.isolated === true && p.inFlight === 0))
    control({ op: 'revoke' })
    const challenge = await listen()
    check(challenge.event === 'fence' && challenge.plan.changeId === challenge.body.changeId)
    const { plan, body } = challenge
    check(body.operation === 'REVOKE' && body.clientId === clients.reader.clientId && body.audience === 'workflow-trace')
    check(body.tenantId === tenantId && body.environmentId === environmentId && body.planDigest === hash(plan))
    const closure = { ...closed, tenantId, environmentId, changeId: body.changeId, closedAt: String(Date.now()) }
    publish(lab.dir, 'closed', Buffer.from(canonical(closure)))
    const issuedAt = Date.now()
    const expiresAt = Math.min(issuedAt + 30_000, Number(plan.closesAt))
    check(expiresAt > issuedAt)
    const fence = controller.sign({ ...body, closedEpoch: closure.closedEpoch, closureDigest: hash(closure),
      issuedAt: String(issuedAt), expiresAt: String(expiresAt) })
    control({ op: 'commit', fence: JSON.parse(canonical(fence)), closure })
    const ack = await listen()
    check(ack.event === 'revoked' && ack.changeId === body.changeId && ack.issuerStopped && ack.readback && ack.directDenied,
      'REVOCATION_UNPROVEN')
    return { closed: true, issuerStopped: true, grantRemoved: true, directDenied: true }
  }
  return { state, assignees:Object.freeze(assignees), fetchImpl, credential, issue, revoke, alive, available, source, runtimeDigest: ready.runtimeDigest }
}

export async function startDirectory(lab, identity) {
  const { clients, jwksUrl } = identity.state
  const byPrincipal = new Map()
  for (const item of Object.values(clients)) {
    if (!item.agentId) continue
    const prior = byPrincipal.get(item.principalId)
    check(!prior || prior === item.agentId)
    byPrincipal.set(item.principalId, item.agentId)
  }
  const agents = [...byPrincipal.values()].map((id, index) => ({ id, name: 'WTI_' + index }))
  publish(lab.dir, 'definition', Buffer.from(JSON.stringify({ version: 1, defaultAgentId: agents[0].id, agents })))
  const definition = new AgentDefinition({ configFile: join(lab.dir, 'definition') })
  const handle = createWorkflowAdmissionHandler({ definition, jwksUrl, fetchImpl: identity.fetchImpl })
  const reads = []
  const endpoint = await serveTLS(lab, 'definition-tls', async (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1')
    const reply = await handle(req, url)
    if (!reply) { res.writeHead(404).end(); return }
    reads.push({ status: reply.status, enabled: reply.body.enabled === true })
    res.writeHead(reply.status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(reply.body))
  })
  return { ...endpoint, reads, definition, byPrincipal }
}

/** Workflow delivery resolves its own target through the existing EPAR
 * provider. Service admission, scheduler reads and Trace are separate uses. */
export function bindResolver(identity, directory, journal) {
  const { clients, directoryOrigin, caFile } = identity.state
  const { scheduler, resolver } = clients
  check(resolver && resolver.principalId === scheduler.principalId && resolver.agentId === scheduler.agentId &&
    resolver.clientId !== scheduler.clientId)
  const callers = identity.assignees.map(k => clients[k].principalId)
  const path = p => '/api/v1/agent-principals/' + uuid(p) + '/agent'
  const get = tlsFetch(directoryOrigin, caFile, callers.map(path))
  const records = []
  async function resolve(principalId, purpose, {nodeVisitId,dispatchIntentId}) {
    check(callers.includes(principalId))
    const attempt = reserveResolution(journal,{ purpose,actorPrincipalId:resolver.principalId,
      ownerPrincipalId:principalId,nodeVisitId,dispatchIntentId })
    let record
    const service = createAgentPrincipalResolutionAccess({
      definition: directory.definition, authServiceOrigin: directoryOrigin,
      acquireCallerToken: async ({ agentId }) => {
        check(agentId === resolver.agentId)
        journal.requireStart()
        return { accessToken: await identity.issue('resolver', 'agent-principal-resolution', 'auth.agent.resolve') }
      },
      async fetchImpl(url, init) {
        check(url === directoryOrigin + path(principalId) && init.method === 'GET' && init.redirect === 'error' && !record)
        attempt.start()
        const reply = await get(url, init)
        const raw = Buffer.from(await reply.clone().arrayBuffer())
        attempt.receive(reply.status,raw)
        record = { invocationId:attempt.invocationId, request:attempt.request,
          status:String(reply.status), bytes:raw.toString('base64url') }
        records.push(hash(record))
        return reply
      },
    })
    try {
      const response = await service.handlers.agent_resolve_principal.resolve({ principalId }, { callerAgentId: scheduler.agentId })
      check(response.ok && response.result.principalId === principalId && record?.status === '200', 'RESOLUTION_UNAVAILABLE')
      attempt.confirm(response.result.agentId)
      return { record, agentId: response.result.agentId }
    } catch (error) {
      attempt.abort()
      throw error
    }
  }
  return { resolve, inventory: () => [...records] }
}
