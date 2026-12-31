import {
  SOURCES, PROFILE, check, same, hash, clone, ordered, canonical, unique,
} from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { validateVector } from '../../../broker/src/capabilities/workflow/trace-wire/protocol.js'
import { openSources, verifyCandidate } from './snapshots.js'
import { verifyGraph, verifyTransfers } from './graph.js'
import { verifyToolTransfers } from './verify-transport.js'
import { facts, taskCount } from './facts.js'
import { inspectInterventionCut } from '../workflow-trace-validation/assistance.js'
import { verifyService } from './verify-svc.js'
import { verifyCore } from './verify-core.js'
import { verifyHarness } from './verify-harness.js'
import { differences } from './census.js'
import { accountForCut } from '../workflow-trace-consumer/accounting.js'
import { pendingCoverage } from '../workflow-trace-consumer/verdict.js'

/** Neither the request nor a producer can set sourceOK. Compute the entire
 * closure in the coordinator, using the private inventory for this run. */
export function verifyClosure(cut, witnesses) {
  const { sources, mode, root, scope, trust, barrierId, clock } = cut
  check(mode === 'FINAL' && scope.view === 'FULL' && same(root,witnesses.permits.root))
  const { deliveryId, ...reader } = scope
  check(same(reader,witnesses.record.reader) && hash(witnesses.record) === witnesses.permits.record)
  for (const sourceId of SOURCES) {
    const source = sources[sourceId]
    check(source.candidate.body.closed && clock() < source.expiresAt, 'CUT_UNSTABLE')
    verifyCandidate({trust, sourceId, barrierId, scope, installed:source.installed, root, mode, now:clock()},source)
  }
  const { nodes, edges } = verifyGraph(cut)
  // The case lifecycle and plan cannot stand in for protected Owner turns,
  // transport obligations or a complete independent source census.
  const intervention = inspectInterventionCut(facts(sources.svc), facts(sources.core), root[2], witnesses.record.domainId)
  if (intervention) check(intervention.complete, intervention.gap)
  const pairs = verifyTransfers(cut,nodes)
  const service = verifyService(cut,pairs,witnesses)
  const original = witnesses.inspect()
  const comparison = differences(sources,original,witnesses)
  const jobs = verifyCore(cut,pairs,service,witnesses,original)
  verifyHarness(cut,jobs,witnesses)
  // Turn numbers belong to one native stream. Generations belong to one Visit.
  const turnsByEpoch = new Map()
  const participants = jobs.map(job => {
    const offset = turnsByEpoch.get(job.prompt.trajectoryEpoch) ?? 0
    const {sourceId,activationId,actor,prompt} = job
    const turns = (job.previous ? [job.previous,job] : [job]).map(({attempt,prompt,tool},i) => ({
      turn:String(offset+i+1), attemptId:attempt.plan.attemptId, generation:String(attempt.generation),
      requestId:attempt.last.delivered.requestId, turnExecutionId:prompt.turnExecutionId,
      messageId:prompt.messageId, callId:tool?.callId ?? null,
    }))
    turnsByEpoch.set(prompt.trajectoryEpoch, offset + turns.length)
    return {nodeVisitId:sourceId, dispatchIntentId:activationId, actorPrincipalId:actor, agentId:prompt.agentId,
      sessionId:'main',trajectoryEpoch:prompt.trajectoryEpoch,turns,...turns.at(-1)}
  })
  const count = taskCount(witnesses.record)
  const transmissions = verifyToolTransfers(witnesses.record.svc.transportCase,root,participants,pairs,sources.svc,count)
  check(transmissions === witnesses.local.broker.reduce((n,b) => n+b.frames.length,0))
  const proof = accountForCut(cut,edges,pairs)
  const coverage = pendingCoverage(sources,proof,{
    edges:String(edges.length), handoffs:String(pairs.length),
    members:String(nodes.size), objects:String(SOURCES.reduce((n,id) => n + sources[id].objects.size,0)),
    bytes:String(SOURCES.reduce((n,id) => n + sources[id].verifiedBytes,0n)),
    modelRequests:String(witnesses.local.model.length), toolCalls:String(witnesses.local.broker.length),
    modelRetries:String(witnesses.record.model.failures.length),
    modelFailures:String(witnesses.local.model.filter(r=>r.status !== '200').length),
    toolTransports:String(transmissions),
    workflowAttempts:String(participants.reduce((sum,p) => sum+p.turns.length,0)),sessions:String(turnsByEpoch.size),
    sessionRows:String(witnesses.harnessCheckpoint.streams.reduce((n,s) => n+s.rows.length+1,0)),
    differences:comparison,
  },count)
  return { edges, participants, coverage, evidenceDigest:proof.digest }
}

function lineage(partitions, seal) {
  return new Map(partitions.map(p => [canonical([p.streamId,p.writerEpoch]),hash(seal)]))
}

/** This entry point obtains its own cut. It never accepts an externally
 * claimed graph, proof object, key, signature or list of participants. */
export async function openFinal(config, grant, store) {
  const { installed, trust, signer, witnesses, access, audit } = config
  check(grant.active() && hash(witnesses.permits) === config.policyDigest)
  const cut = await openSources({ workflowInstanceId:grant.selected.workflowInstanceId, scope:grant.scope,
    trust, installed, store, signer, guard:grant.guard })
  const { root, barrierId, mode, sources, clock } = cut
  const { edges, participants, coverage, evidenceDigest } = verifyClosure(cut,witnesses)
  const rows = ordered(SOURCES.map(id => [id, sources[id].sourceSnapshotId, hash(sources[id].candidate)]))
  unique(rows, row => row[1])
  const vector = [PROFILE, barrierId, [root], rows]
  const barrierVectorDigest = hash(vector)
  const closureDigest = hash([barrierVectorDigest, rows.map(([id]) => sources[id].candidate.body.manifestDigest), ordered(edges)])
  const seals = []
  const expiresAt = Math.min(grant.expiresAt,...SOURCES.map(id => sources[id].expiresAt))
  try {
    for (const [id, sourceSnapshotId, localProofDigest] of rows) {
      const { candidate, request } = sources[id]
      grant.beforeSeal()
      check(clock() < expiresAt, 'SNAPSHOT_EXPIRED')
      validateVector(vector, barrierId, root, id, candidate)
      const { catalogDigest, manifestDigest } = candidate.body
      const { seal } = await request('seal', {
        sourceSnapshotId, mode, catalogDigest, manifestDigest, vector, barrierVectorDigest, closureDigest,
      })
      const result = trust.verify(id, 'SEAL', seal)
      check(same(result, { candidate, localProofDigest, barrierVectorDigest, closureDigest }))
      seals.push(clone(seal))
    }
    grant.beforeSeal()
    check(audit.writeAudit({action:'CLOSURE',barrierVectorDigest,closureDigest,sealDigests:seals.map(hash)}) === true)
    const entries = rows.map(([id],i) => {
      const manifest = sources[id].manifest
      installed[id].predecessors = lineage(manifest.partitions,seals[i])
      return {sourceId:id, manifest, seal:seals[i]}
    })
    const snapshotId = hash([vector,closureDigest,seals.map(hash)])
    const manifest = { wireProfile:PROFILE, snapshotId, expiresAt:String(expiresAt), root, vector, closureDigest,
      barrierVectorDigest, entries, participants, coverage, evidenceDigest, policyDigest:config.policyDigest }
    const manifestDigest = hash(manifest)
    return { cut, manifest, manifestDigest, snapshotId, expiresAt }
  } catch (error) {
    // Unconfirmed seal writes cannot be retried against an old predecessor.
    access.stop()
    throw error
  }
}
