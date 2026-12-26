import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {attemptIdFor} from '../../../workflow-execution/src/attempt-identity.js'
import {checkLedger} from '../../src/workflow-trace-reader/verify-ledger.js'
import {hashBytes} from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

function records() {
  const workflowInstanceId = randomUUID()
  const nodeVisitId = randomUUID()
  const dispatchIntentId = randomUUID()
  const ownerPrincipalId = randomUUID()
  const job = {version:1,sourceId:nodeVisitId,activationId:dispatchIntentId,actor:ownerPrincipalId}
  const rows = []
  function push(kind,atMs,fields = {}) {
    rows.push({workflowInstanceId,nodeVisitId,kind,atMs,...fields})
  }
  for (const generation of [1,2]) {
    const base = generation === 1 ? 0 : 1600
    const attemptId = attemptIdFor(nodeVisitId,generation)
    push('attempt_planned',base+1, {dispatchIntentId,ownerPrincipalId,attemptId,
      preDeliveryWorkflowStateVersion:1,deliveryProtocol:'write_ahead_v1',
      ...(base ? {generation,retryReason:'stale_no_progress'} : {})})
    push('delivery_started',base+2)
    push('run_delivered',base+3,{requestId:attemptId,messageId:randomUUID(),sessionId:'main',agentId:'agt_a',
      workflowStateVersionAtDispatch:base ? 2 : 1,reconciliationHandle:randomUUID()})
    push('reconciled',base+4,base ? {verdict:'SETTLED',judgment:'transition_committed'} :
      {verdict:'NEEDS_REVIEW',judgment:'run_ended_no_submission'})
    if (!base) push('stale_superseded',1504,{observedWorkflowStateVersion:1})
  }
  function verify(delay = 1500) {
    const items = rows.map(e => {
      const {kind,workflowInstanceId,atMs,...data} = e
      const native = {...data,eventType:kind}
      if (kind === 'attempt_planned') native.generation = String(e.generation ?? 1)
      return {native,objects:[{}],bytes:Buffer.from(JSON.stringify(e)+'\n')}
    })
    const c = {select:() => items,bytes:r => r.bytes}
    const ledger = {lines:items.map(r => hashBytes(r.bytes)),digest:hashBytes(Buffer.concat(items.map(r => r.bytes)))}
    return checkLedger(c,{ledger},[job],workflowInstanceId,delay)
  }
  return {rows,job,verify}
}

test('WEC1-004 accepts the settled first turn at the exact retry threshold and keeps both attempts',() => {
  const {job,verify} = records()
  assert.equal(verify().size,2)
  assert.equal(job.previous.attempt.generation,1)
  assert.equal(job.attempt.generation,2)
  assert.equal(job.attempt.last.previousAttemptId,job.previous.attempt.plan.attemptId)
  assert.equal(job.previous.attempt.rows[3].judgment,'run_ended_no_submission')
  assert.throws(() => records().verify(60000))
  assert.throws(() => records().verify(0))
})

test('reserializing a divergent ledger and its digest cannot invent continuation evidence',() => {
  for (const change of [
    rows => rows.splice(0,5),
    rows => rows.splice(3,1),
    rows => { rows[3].judgment = 'run_outcome_unknown' },
    rows => { rows[4].atMs-- },
    rows => { rows[4].atMs = rows[5].atMs+1 },
    rows => { rows[2].workflowStateVersionAtDispatch++ },
    rows => { rows[4].observedWorkflowStateVersion++ },
    rows => { rows[5].preDeliveryWorkflowStateVersion++ },
    rows => { rows[5].retryReason = 'owner_assistance_resolved' },
    rows => { rows[5].generation++ },
    rows => { rows[5].attemptId = rows[0].attemptId },
    rows => { rows[7].requestId = rows[0].attemptId },
    rows => { rows[7].messageId = rows[2].messageId },
    rows => { rows[7].agentId = 'agt_b' },
    rows => { rows[7].sessionId = 'elsewhere' },
    rows => { rows[7].reconciliationHandle = rows[2].reconciliationHandle },
  ]) {
    const {rows,verify} = records()
    change(rows)
    assert.throws(() => verify())
  }
})
