/** Require the pre-admitted transition count at both ends. Source proof
 * is pending delivery until the last authorized, audited receipt check. */
import { PROFILE, SOURCES, check, array, same, hash, clone, fields, ordinal, digest,
} from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

const axes = {
  requestedView:'FULL',profile:'PROTECTED',denominatorKnown:true,structure:'VERIFIED',
  attribution:'EXACT',content:'VERIFIED',finality:'FINAL',disclosure:'FULL',obligations:'SETTLED',
  delivery:'PENDING',viewOK:false,complete:false,verifiedThroughCut:false,
}
const counters = 'edges handoffs members objects bytes modelRequests modelRetries modelFailures toolCalls ' +
  'toolTransports workflowAttempts sessions sessionRows'

// The business result is a fact about this workflow's Svc event sequence.
// Never manufacture a business acknowledgement from successful delivery.
function outcome(source,count = 2) {
  check([2,5,6].includes(count))
  const rows = [...source.events.values()]
  const events = rows.filter(e=>e.kind === 'SVC_EVENT')
    .sort((a,b)=>Number(a.native.eventSequence)-Number(b.native.eventSequence))
  const [fence] = array(rows.filter(e=>e.kind === 'SVC_CHECKPOINT'),1)
  for (const [i,row] of array(events,count+1).entries()) {
    const n = row.native
    check(row.stage === 'COMMITTED' && n.eventSequence === String(i+1) &&
      n.workflowStateVersion === n.eventSequence &&
      n.eventType === (i ? 'WORKFLOW_TRANSITION_COMMITTED' : 'INSTANCE_CREATED'),'INDEX_LAG')
  }
  const {workflowStateVersion,eventSequence} = events.at(-1).native
  check(fence.stage === 'FENCED' && fence.native.workflowStateVersion === workflowStateVersion,'INDEX_LAG')
  return {source:'svc',fact:'TRANSITIONS_COMMITTED',workflowStateVersion,eventSequence}
}

export function pendingCoverage(sources,proof,measured,count) {
  const businessOutcome = outcome(sources.svc,count)
  const value = { ...measured, ...axes, businessOutcome,business:businessOutcome.fact,
    gaps:[],accounting:proof.accounting }
  requirePending(value)
  for (const [k,v] of Object.entries(proof.sizes)) check(value[k] === v,'INDEX_LAG')
  return value
}

export function requirePending(value) {
  fields(value,[...Object.keys(axes),counters,'business businessOutcome gaps differences accounting'].join(' '))
  for (const [k,v] of Object.entries(axes)) check(value[k] === v,'INDEX_LAG')
  for (const k of counters.split(' ')) ordinal(value[k])
  array(value.gaps,0)
  const business = fields(value.businessOutcome,'source fact workflowStateVersion eventSequence')
  check(business.source === 'svc' && business.fact === value.business && value.business === 'TRANSITIONS_COMMITTED')
  ordinal(business.eventSequence,1)
  ordinal(business.workflowStateVersion,1)
  fields(value.accounting,'partitions objectGroups obligations')
  for (const n of Object.values(value.accounting)) ordinal(n,1)
  let members = 0n
  for (const [i,row] of array(value.differences,SOURCES.length).entries()) {
    fields(row,'sourceId members unit expected observed missing unexpected conflicting')
    check(row.sourceId === SOURCES[i] && row.unit === ['EVENT','NATIVE_OBJECT','PARTITION'][i] &&
      ordinal(row.expected,1) === ordinal(row.observed,1) &&
      (row.unit === 'PARTITION' || row.expected === row.members) &&
      row.missing === '0' && row.unexpected === '0' && row.conflicting === '0','INDEX_LAG')
    members += ordinal(row.members,1)
  }
  check(String(members) === value.members,'INDEX_LAG')
}

export function verifyAccounting(manifest,sources,proof,count) {
  requirePending(manifest.coverage)
  for (const [k,v] of Object.entries(proof.sizes)) check(manifest.coverage[k] === v,'INDEX_LAG')
  check(same(manifest.coverage.businessOutcome,outcome(sources.svc,count)) &&
    same(manifest.coverage.accounting,proof.accounting) &&
    digest(manifest.evidenceDigest) === proof.digest,'DIGEST_MISMATCH')
}

// Called after receipt verification, receiver acknowledgement, independent
// Svc comparison and release of all holds. Recheck before and after audit.
// Never accept caller-supplied booleans, a manifest alone or a previous receipt.
export function deliveredTrace(slot,finished,consumed,pages,{receiver,trust,audit}) {
  const {grant,state} = slot
  const {manifest,manifestDigest,snapshotId,expiresAt} = state
  const body = trust.verify('receiver','RECEIPT',finished)
  check(same(body,finished.body) && body.wireProfile === PROFILE)
  const {scope} = grant
  const c = manifest.coverage
  requirePending(c)
  check(digest(manifest.evidenceDigest) && grant.selected.workflowInstanceId === manifest.root[2] &&
    hash(manifest) === manifestDigest && body.manifestDigest === manifestDigest &&
    manifest.snapshotId === snapshotId && body.snapshotId === snapshotId &&
    body.expiresAt === manifest.expiresAt && Number(body.expiresAt) === expiresAt &&
    body.deliveryId === scope.deliveryId && body.authEpoch === scope.authEpoch &&
    body.subject === scope.actorPrincipalId && body.receiver === scope.recipient &&
    body.view === scope.view && body.view === c.requestedView && body.EOF === true &&
    body.verifiedMembers === c.members && body.verifiedBytes === c.bytes &&
    consumed.has(body.receiptId) && consumed.has(body.deliveryId),'DIGEST_MISMATCH')
  check(Number.isSafeInteger(pages) && pages > 0 &&
    pages === SOURCES.reduce((n,id)=>n+state.cut.sources[id].pages.length,0),'INTERRUPTED')
  const coverage = { ...clone(c), sourceOK:true,viewOK:true,delivery:'VERIFIED',pages:String(pages),
    verifiedThroughCut:true,complete:true }
  const result = {coverage,finished}
  for (const k of ['requestedView','profile','finality','disclosure','delivery','complete','businessOutcome',
    'denominatorKnown','verifiedThroughCut','gaps']) result[k] = coverage[k]
  function current() {
    trust.assertCurrent()
    grant.beforeSeal()
    check(grant.active() && receiver.available() && Date.now() < expiresAt,'SNAPSHOT_EXPIRED')
  }
  current()
  check(audit.writeAudit({action:'VERIFIED',receipt:hash(finished),deliveryId:scope.deliveryId}) === true)
  current()
  return result
}
