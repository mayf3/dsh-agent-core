import { randomUUID } from 'node:crypto'
import { PROFILE, SOURCES, check, fields, array, string, uuid, same, hash, canonical, ordered, unique,
  ordinal, PAGE_BYTES, encode } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'
import { validateVector, pageRange } from '../../../broker/src/capabilities/workflow/trace-wire/protocol.js'
import { verifyCandidate } from './snapshots.js'
import { verifyGraph, verifyTransfers } from './graph.js'
import { verifyToolTransfers } from './verify-transport.js'
import { receiveSource } from './received-source.js'
import { bundle, exerciseBundle } from './bundle.js'
import { actorFor, taskCount, identical, one } from './facts.js'
import { verifyCensus } from './census.js'
import { accountForCut, verifyEvidenceView } from '../workflow-trace-consumer/accounting.js'
import { requirePending, verifyAccounting } from '../workflow-trace-consumer/verdict.js'
import { submissionIndex } from '../workflow-trace-consumer/submissions.js'
import { bindReceivedTrace, consumeDebugTrace } from '../workflow-trace-consumer/managed.js'

function validateManifest(manifest, binding, scope, trust, clock) {
  const { record, permits, installed } = binding
  const { entries, vector, snapshotId, root, expiresAt, closureDigest, coverage, participants } = fields(manifest,
    'wireProfile snapshotId expiresAt root vector closureDigest barrierVectorDigest entries participants coverage evidenceDigest policyDigest')
  const { deliveryId, ...reader } = scope
  check(uuid(deliveryId) && same(reader,record.reader) && same(root,permits.root) && scope.view === 'FULL' &&
    scope.purpose === 'workflow-debug' &&
    manifest.policyDigest === hash(permits) && hash(record) === permits.record)
  check(manifest.wireProfile === PROFILE && hash(vector) === manifest.barrierVectorDigest)
  const barrierId = uuid(vector[1])
  const until = ordinal(expiresAt,1)
  check(until > BigInt(clock()) && until <= ordinal(record.expiresAt))
  requirePending(coverage)
  array(entries,SOURCES.length)
  const reads = new Map()
  for (const [i,entry] of entries.entries()) {
    const { sourceId, seal } = fields(entry,'sourceId manifest seal')
    check(sourceId === SOURCES[i])
    const proof = trust.verify(sourceId,'SEAL',seal)
    const { candidate } = fields(proof,'candidate localProofDigest barrierVectorDigest closureDigest')
    validateVector(vector,barrierId,root,sourceId,candidate)
    check(proof.barrierVectorDigest === manifest.barrierVectorDigest && proof.closureDigest === closureDigest &&
      proof.localProofDigest === hash(candidate) && candidate.body.closed && until <= ordinal(candidate.body.expiresAt))
    const info = installed[sourceId]
    const { sourceSnapshotId } = verifyCandidate({ trust, sourceId, barrierId, scope, installed:info,
      root,mode:'FINAL',now:clock() }, { candidate, manifest:entry.manifest })
    reads.set(sourceId,receiveSource({ sourceId,sourceSnapshotId,manifest:entry.manifest, root,
      expiresAt:Number(expiresAt),clock, classes:permits.classifications }))
  }
  check(snapshotId === hash([vector,closureDigest,entries.map(e => hash(e.seal))]))
  array(permits.sessions,record.agents.length)
  unique(permits.sessions,s => string(s.agentId))
  unique(permits.sessions,s => string(s.trajectoryEpoch))
  check(coverage.sessions === String(permits.sessions.length))
  array(participants,taskCount(record))
  unique(participants,p => p.nodeVisitId)
  unique(participants,p => p.dispatchIntentId)
  const seen = new Map()
  const turns = participants.flatMap(p => p.turns)
  check(coverage.workflowAttempts === String(turns.length))
  for (const field of ['turnExecutionId','attemptId','messageId']) unique(turns,t => string(t[field]))
  for (const [i,p] of participants.entries()) {
    const actor = actorFor(record,i)
    const permitted = one(permits.sessions,s => s.agentId === actor.agentId)
    const start = seen.get(permitted.trajectoryEpoch) ?? 0
    const count = record.model.retryDelayMs && i === 0 ? 2 : 1
    for (const [j,t] of array(p.turns,count).entries()) {
      fields(t,'turn generation attemptId requestId turnExecutionId messageId callId')
      check(t.turn === String(start+j+1) && t.generation === String(j+1) && t.requestId === t.attemptId &&
        t.attemptId === attemptIdFor(p.nodeVisitId,j+1) && (j+1 === count ? string(t.callId) : t.callId === null))
    }
    for (const [key,value] of Object.entries(p.turns.at(-1))) check(p[key] === value)
    check(p.agentId === permitted.agentId && p.sessionId === permitted.sessionId &&
      p.trajectoryEpoch === permitted.trajectoryEpoch && p.actorPrincipalId === actor.principalId)
    seen.set(permitted.trajectoryEpoch,start+count)
  }
  return reads
}

function verifyIdentities(manifest, sources) {
  const core = [...sources.core.events.values()]
  const sessions = [...sources.harness.events.values()]
  const actual = core.filter(e => e.kind === 'ROUTER' && e.stage === 'RESULT')
  const plans = core.filter(e => e.kind === 'EXECUTION' && e.native.eventType === 'attempt_planned')
  array(actual,Number(manifest.coverage.workflowAttempts))
  array(plans,actual.length)
  for (const p of manifest.participants) {
    const session = sessions.filter(e => e.native.trajectoryEpoch === p.trajectoryEpoch)
    check(session.length && session.every(e => e.native.agentId === p.agentId && e.native.sessionId === p.sessionId))
    const stream = manifest.participants.filter(row => row.trajectoryEpoch === p.trajectoryEpoch)
    const expected = stream.flatMap(row => row.turns)
    const prompts = array(session.filter(e => e.kind === 'TRANSFER' && e.stage === 'RECEIVE'),expected.length)
    const actions = array(session.filter(e => e.kind === 'TOOL' && e.stage === 'INPUT'),stream.length)
    for (const turn of p.turns) {
      const i = Number(turn.turn)-1
      const t = {...p,...turn}
      const row = one(actual,e => e.native.turnExecutionId === t.turnExecutionId)
      for (const k of ['agentId','nodeVisitId','actorPrincipalId','requestId','attemptId','messageId','trajectoryEpoch','sessionId']) {
        check(row.native[k] === t[k])
      }
      const plan = one(plans,e => e.native.attemptId === t.attemptId)
      check(plan.native.generation === t.generation && plan.native.dispatchIntentId === t.dispatchIntentId &&
        plan.native.nodeVisitId === t.nodeVisitId && plan.native.ownerPrincipalId === t.actorPrincipalId)
      check(prompts[i].native.turnExecutionId === t.turnExecutionId && prompts[i].native.messageId === t.messageId &&
        prompts[i].handoff.body.operationId === t.attemptId)
      const matches = actions.filter(e => e.native.turn === t.turn)
      check(t.callId === null ? !matches.length : array(matches,1)[0].native.callId === t.callId)
    }
  }
}

function advance(installed, manifest) {
  for (const { sourceId,seal,manifest:source } of manifest.entries) {
    const digest = hash(seal)
    installed[sourceId].predecessors = new Map(source.partitions.map(p => [canonical([p.streamId,p.writerEpoch]),digest]))
  }
}

export function receiptBody(scope, manifest, manifestDigest, receiptId) {
  return { wireProfile:PROFILE, receiptId:uuid(receiptId), deliveryId:scope.deliveryId, receiver:scope.recipient,
    subject:scope.actorPrincipalId,authEpoch:scope.authEpoch,view:'FULL',snapshotId:manifest.snapshotId,manifestDigest,
    verifiedBytes:manifest.coverage.bytes,verifiedMembers:manifest.coverage.members,EOF:true,expiresAt:manifest.expiresAt }
}

// A registered installation accepts exactly one closed root revision. Two
// independent reads may differ in permissions, cursors and seal ancestry.
// Their verified event sequences (including all original object commitments)
// and participants must agree. This digest stays inside the receiver.
export function contentIdentity(manifest) {
  const streams = manifest.entries.flatMap(({sourceId,manifest:source}) =>
    source.partitions.map(p => [sourceId,p.streamId,p.writerEpoch,p.firstSeq,p.lastSeq,p.count,p.membersDigest]))
  return hash([manifest.root,manifest.participants,ordered(streams)])
}

/** One provisioned process, one protected root, many serial reads. A failed
 * verification fences the process. No API exists to sign a caller's digest.
 * The private signing key is generated in the recipient and never returned. */
export function createRecipient({ binding, trust, signer, clock = Date.now }) {
  const spent = new Set()
  let current
  let previousContent
  let stopped = false
  let total = 0
  const live = () => {
    trust.assertCurrent()
    check(!stopped && current && clock() < Number(current.manifest.expiresAt), 'SNAPSHOT_EXPIRED')
  }
  function begin(scope,manifest,manifestDigest) {
    if (current) {
      live()
      check(same(current.scope,scope) && current.manifestDigest === manifestDigest)
      return
    }
    const reads = validateManifest(manifest,binding,scope,trust,clock)
    check(!spent.has(scope.deliveryId) && !spent.has(manifest.snapshotId))
    spent.add(scope.deliveryId)
    spent.add(manifest.snapshotId)
    current = { scope,manifest,manifestDigest,reads }
    advance(binding.installed,manifest)
  }
  function finish(payload, deadline) {
    live()
    const { manifest,manifestDigest,scope,reads } = current
    identical(payload,{snapshotId:manifest.snapshotId,manifestDigest,EOF:true})
    const sources = Object.fromEntries(SOURCES.map(id => [id,reads.get(id).finish()]))
    const cut = { root:manifest.root, sources, trust,clock }
    const {nodes,edges} = verifyGraph(cut)
    verifyCensus(manifest.coverage.differences,sources)
    const handoffs = verifyTransfers(cut,nodes)
    check(String(edges.length) === manifest.coverage.edges && String(handoffs.length) === manifest.coverage.handoffs)
    const digest = hash([manifest.barrierVectorDigest,manifest.entries.map(e => hash(e.manifest)),ordered(edges)])
    check(digest === manifest.closureDigest,'DIGEST_MISMATCH')
    verifyIdentities(manifest,sources)
    const transmissions = verifyToolTransfers(binding.record.svc.transportCase,manifest.root,manifest.participants,handoffs,sources.svc,taskCount(binding.record))
    check(String(transmissions) === manifest.coverage.toolTransports)
    const delivery = current
    function bound() {
      live()
      check(current === delivery && clock() < deadline,'SNAPSHOT_EXPIRED')
    }
    const proof = accountForCut(cut,edges,handoffs)
    verifyAccounting(manifest,sources,proof,taskCount(binding.record))
    const view = Object.freeze({...bundle(manifest,sources,bound),evidence:proof.bind(bound)})
    const counts = exerciseBundle(view)
    verifyEvidenceView(view)
    const index = submissionIndex(view,bound)
    const identity = contentIdentity(manifest)
    check(!previousContent || previousContent === identity, 'DIGEST_MISMATCH')
    bound()
    const finished = signer.sign(receiptBody(scope,manifest,manifestDigest,randomUUID()))
    const reader = bindReceivedTrace({view,index,finished,scope,trust,live:bound})
    const reply = consumeDebugTrace(reader,binding.permits.root[2],counts,binding.record.fixture)
    bound()
    previousContent = identity
    current = undefined
    total = 0
    return reply
  }
  function accept(envelope, deadline) {
    check(!stopped)
    try {
      check(Number.isSafeInteger(deadline) && clock() < deadline,'SNAPSHOT_EXPIRED')
      const { scope, releaseId, range, snapshotId, manifestDigest, payload, cursor } =
        fields(envelope,'scope releaseId range snapshotId manifestDigest payload cursor')
      check(!spent.has(uuid(releaseId)) && encode(payload).length <= PAGE_BYTES)
      spent.add(releaseId)
      total += encode(payload).length
      check(total <= 512 * 1024 * 1024,'RESOURCE_LIMIT')
      if (typeof range.partition === 'string') {
        check(cursor === null && range.itemCount === '1' && range.firstOrdinal === '0' && range.pageDigest === hash(payload))
        if (range.partition === 'manifest') {
          check(hash(payload) === manifestDigest && payload.snapshotId === snapshotId)
          begin(scope,payload,manifestDigest)
        } else check(range.partition === 'finished')
      }
      live()
      check(same(scope,current.scope) && current.manifestDigest === manifestDigest && current.manifest.snapshotId === snapshotId)
      if (range.partition === 'finished') return finish(payload,deadline)
      if (range.partition !== 'manifest') {
        const sourceId = range.partition[1]
        check(SOURCES.includes(sourceId) && same(pageRange(sourceId,payload),range))
        current.reads.get(sourceId).page(string(cursor),payload)
      }
      live()
      return { accepted:releaseId }
    } catch (error) {
      stopped = true
      current = undefined
      throw error
    }
  }
  return Object.freeze({accept,stop() { stopped = true; current = undefined }})
}
