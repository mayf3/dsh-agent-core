import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { createCorePort } from '../../packages/production-runtime/src/workflow/trace-source/port.js'
import { createPrivate, publish, createSegment, localWatermark, recoverFrames } from '../../packages/production-runtime/src/workflow/trace-source/storage.js'
import { replayAudit } from './audit.mjs'
import { check, hash, hashBytes, encode, same, digest, uuid, clone, string } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { verifyProfile } from '../../packages/broker/src/capabilities/workflow/trace-wire/trust.js'
import { scopeOf } from '../../packages/broker/src/capabilities/workflow/trace-wire/protocol.js'
import { createAccess } from '../../packages/broker/src/capabilities/workflow/trace-access/authority.js'
import { machineTickets } from '../../packages/broker/src/capabilities/workflow/trace-access/tickets.js'
import { coreRoot, revision } from './lab.mjs'
import { readerContext } from './harness.mjs'
import { startReceiver } from './receiver.mjs'

/** The laboratory has exactly one domain, one definition, one ephemeral root
 * channel, one native main per actor, one reader and no old agent homes. */
export async function admit({ lab, identity, directory, core, service, model, cwd, profile }) {
  verifyProfile()
  const { clients } = identity.state
  const { domainId, definitionVersionId, transitionDefinitionIds, catalog } = service.ready
  check(catalog?.sourceVersion === '2','UNPAIRED_BUILD')
  const ctx = readerContext(lab, identity)
  const receiver = await startReceiver(lab)
  core.receiver = receiver
  const { measureBuild } = await import(pathToFileURL(join(cwd, 'scripts/workflow-trace/client.mjs')))
  const agents = identity.assignees.map(key => {
    const { agentId, principalId } = clients[key]
    const agent = directory.definition.getAgent(agentId)
    check(agent.id === agentId && agent.disabled === false && directory.byPrincipal.get(principalId) === agentId)
    return { agentId, principalId, sessionId: 'main' }
  })
  const definitionDigest = hashBytes(readFileSync(join(lab.dir, 'definition')))
  check(identity.alive() && clients.resolver && model.alive() && service.alive() && !core.journal.root())
  check(!service.witness.length && !model.observe().calls.length && !core.journal.pending())
  check(directory.reads.length === (profile ? 2 : service.ready.fixture === 'SerialFive' ? 5 : 0) &&
    directory.reads.every(row => row.status === 200 && row.enabled === true))
  const five = service.ready.fixture === 'SerialFive'
  check(agents.length === (five ? 5 : 2) && transitionDefinitionIds.length === (five || profile ? 11 : 2))
  for (const key of ['principalId','agentId']) check(new Set(agents.map(a => string(a[key]))).size === agents.length)
  check(new Set(transitionDefinitionIds.map(id => uuid(id))).size === transitionDefinitionIds.length)
  const record = {
    tenantId: ctx.tenantId, environmentId: ctx.environmentId, runId: lab.id, domainId: uuid(domainId),
    creatorPrincipalId: uuid(clients.creator.principalId), schedulerPrincipalId: uuid(clients.scheduler.principalId),
    receiver: { pid:receiver.pid,key:receiver.publicKey },
    definitionVersionId: uuid(definitionVersionId), transitions: profile ?
      (profile === 'AuthorReturn' ? [0,1,2,3,5,6] : [0,1,2,3,4]).map(i => transitionDefinitionIds[i]) :
      transitionDefinitionIds.slice(0,agents.length), definitionDigest,
    ...(profile ? {fixture:'AuthorReview',profile,edges:transitionDefinitionIds,
      definitionKey:string(service.ready.definitionKey),
      graphDigest:digest(service.ready.definitionDigest)} : {}),
    ...(five ? {fixture:'SerialFive', graphDigest:digest(service.ready.definitionDigest),
      alternativeEdges:transitionDefinitionIds.slice(agents.length)} : {}),
    identitySource: identity.source, contractDigest: digest(identity.runtimeDigest), model: model.build,
    core: { revision: revision(coreRoot), catalog: core.journal.catalog, keys: core.coreKeys },
    svc: { build: service.build, keys: service.ready.svcKeys, catalog, pid: service.pid,
      ...(service.transportCase ? {transportCase:service.transportCase} : {}) },
    harness: { revision: revision(cwd), build: measureBuild(coreRoot) }, agents, reader: ctx, parentPid: process.pid,
    createdAt: String(Date.now()), expiresAt: String(Date.now() + 1_800_000),
  }
  const path = join(lab.dir, 'deployment')
  publish(lab.dir, 'deployment', encode(record))
  const frozen = hash(record)
  function current() {
    return hash(record) === frozen && hashBytes(readFileSync(path)) === frozen && record.parentPid === process.pid &&
      service.available() && directory.active() && identity.available() && receiver === core.receiver &&
      receiver.available() && Date.now() < Number(record.expiresAt) &&
      definitionDigest === hashBytes(readFileSync(join(lab.dir, 'definition'))) &&
      record.svc.pid === service.pid && same(record.svc.catalog, service.ready.catalog)
  }
  check(current(), 'UNFENCED_ROUTE')
  const registration = { record: clone(record), current, commitment: frozen }
  core.authority.bind(registration,model.alive)
  model.install(core.authority.requireStart)
  return registration
}

function auditPort(lab) {
  const epoch = randomUUID()
  const control = createPrivate(join(lab.dir, 'audit-point'))
  const watermark = localWatermark(control, epoch)
  let running = true
  const segment = createSegment({ dir: createPrivate(join(lab.dir, 'audit')), epoch, capacity: 64 * 1024 * 1024,
    current: id => running && id === epoch, witness: watermark.record })
  const counts = new Map()
  function writeAudit(row) {
    segment.append(row)
    counts.set(row.action, (counts.get(row.action) ?? 0) + 1)
    if (row.outcome) {
      const key = row.action + '_' + row.outcome
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return true
  }
  lab.add(() => { running = false; segment.close() })
  function verify(receipts,reader) {
    const point = watermark.read()
    const rows = recoverFrames(segment.path,point,control)
    check(same(replayAudit(rows.map(r => r.data),receipts,reader),Object.fromEntries(counts)),'INDEX_LAG')
    return {frames:point.count,checkpoint:hash(point),verified:true}
  }
  return { writeAudit, verify, counts: () => Object.fromEntries(counts) }
}

export function authorize({ registration, lab, identity, core, service, run, resolver, onStep = () => {} }) {
  const { record, current, commitment } = registration
  check(hash(record) === commitment)
  const { root, harness, svcCheckpoint, harnessCheckpoint, frozen } = run
  const { reader, definitionVersionId, domainId, expiresAt } = record
  check(current() && record.harness.build === harness.buildDigest && record.model.model && !frozen.pending &&
    frozen.closed && svcCheckpoint.fenced && svcCheckpoint.workflowInstanceId === root[2] &&
    same(record.agents, harness.agents.map(({agentId,principalId}) => ({agentId,principalId,sessionId:'main'}))))
  check(same(record.core.catalog, frozen.catalog) && same(record.reader, readerContext(lab, identity)))
  check(frozen.events[0].kind === 'ORIGIN' && frozen.events[0].native.entryId === record.runId)
  const evidence = frozen.events.flatMap(e => e.objects.filter(o => o.stage === 'RESOLUTION').map(o =>
    hash(JSON.parse(frozen.getObject(o.objectId, o.sourceVersion)))))
  check(evidence.length >= record.agents.length && same(evidence, resolver.inventory()))
  const sessions = harnessCheckpoint.streams.map(({agentId,streamId,trajectoryEpoch,workerId,ownerPid,pid,ownerGeneration,processGeneration}, i) => {
    const actual = harness.workers[i]
    check(pid > 0 && pid !== ownerPid && ownerPid === harness.pid && ownerGeneration === harness.ownerGeneration)
    check(processGeneration === '1' && same({ agentId, streamId, trajectoryEpoch, workerId, processGeneration }, actual))
    const turns = run.local.prompts.filter(p => p.agentId === agentId)
    check(agentId === record.agents[i].agentId && turns.length === (record.profile && !i ? record.model.tasks-1 : record.model.retryDelayMs && !i ? 2 : 1) &&
      turns.every(p => p.trajectoryEpoch === trajectoryEpoch))
    return { agentId, streamId, trajectoryEpoch, workerId, sessionId: 'main' }
  })
  const permits = { record: hash(record), sessions, root, classifications: ['CONTROLLED'], keys: hash(run.keys) }
  const policyDigest = hash(permits)
  publish(lab.dir, 'policy', encode(permits))
  const audit = auditPort(lab)
  const acquire = machineTickets({ issuer: identity.state.issuer, jwksUrl: identity.state.jwksUrl,
    fetchImpl: identity.fetchImpl, obtain: required => identity.issue('reader', 'workflow-trace', required) })
  const access = createAccess({
    binding: { context: reader, expiresAt: Number(expiresAt), definitionVersionId, policyDigest },
    acquire, writeAudit: audit.writeAudit,
    current(subject, phase, detail) {
      if (subject.workflowInstanceId !== root[2] || subject.view !== 'FULL' || subject.definitionVersionId !== definitionVersionId ||
          subject.policyDigest !== policyDigest || hashBytes(readFileSync(join(lab.dir,'policy'))) !== policyDigest) return false
      const { deliveryId, ...bound } = subject.scope
      if (!same(bound, reader) || !harness.available() || !current()) return false
      if (phase === 'SOURCE') {
        if (!same(scopeOf(detail.request.body.context), subject.scope)) return false
        if (detail.response && detail.action === 'readPartition') {
          const page = detail.response.body.result
          if (page.partition.length === 2) for (const row of page.items) {
            if (!same(row.root, root) || row.objects.some(o => !permits.classifications.includes(o.classification))) return false
            if (detail.sourceId === 'harness' && !sessions.some(s =>
              s.trajectoryEpoch === row.native.trajectoryEpoch && s.agentId === row.native.agentId &&
              s.streamId === row.eventKey[1] && s.sessionId === row.native.sessionId)) return false
          }
        }
      }
      return true
    },
  })
  const corePort = createCorePort({
    domainId, trust: run.trust, signers: core.signers,
    observe: () => ({ ...run.inspect(), protectedFromStart: current() && record.core.catalog.sourceVersion === frozen.catalog.sourceVersion }),
    authorize: ({ body, root: found, catalog }) => access.sourcePermitted({body}) &&
      current() && same(found, root) && same(catalog, frozen.catalog),
    writeAudit: audit.writeAudit,
  })
  lab.add(() => { access.stop(); corePort.stop(); run.close() })
  function port(sourceId, catalog, checkpoint, request) {
    check(!checkpoint.previousSealDigest)
    return { domainId, catalog, checkpointDigest: digest(checkpoint.checkpointDigest), classes: permits.classifications,
      request: value => {
        onStep({ sourceId, action: value.body.action })
        return request(value)
      } }
  }
  const installed = {
    svc: port('svc', record.svc.catalog, svcCheckpoint, service.sendProof),
    harness: port('harness', harness.catalog, harnessCheckpoint, harness.client.request),
    core: port('core', frozen.catalog, frozen, corePort.request),
  }
  return { installed, access, corePort, audit, policyDigest, permits, record, trust: run.trust, receiver:core.receiver,
    witnesses: { record, permits, local: run.local, inspect: run.inspect, svcCheckpoint, harnessCheckpoint },
    signer: core.signers.REQUEST, scratch: createPrivate(join(lab.dir, 'receiver')) }
}
