import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { expectedOutbox,matchQueued } from '../../src/workflow-trace-reader/verify-svc.js'

function independent() {
  const root = randomUUID()
  const transitions = [randomUUID(),randomUUID()]
  const chain = Array.from({length:3},() => ({native:{eventId:randomUUID(),nodeVisitId:randomUUID()}}))
  const active = new Map(chain.slice(0,2).map(({native},i) =>
    [randomUUID(),{native,eventKey:['svc','activations','1',String(i+1),'0']}]))
  const expected = () => expectedOutbox(root,chain,active,transitions)
  const rows = []
  const forum = (eventKey,eventType,i,extra) => {
    const payload = {workflowInstanceId:root,eventType,...extra}
    rows.push([{native:{eventId:chain[i].native.eventId}},
      {event_key:eventKey,payload,outbox_kind:'FORUM_EVENT',workflow_instance_id:root}])
  }
  forum('wf_created:'+root,'workflow_created',0)
  for (const [i,transitionDefinitionId] of transitions.entries()) {
    forum('transition_committed:'+chain[i+1].native.eventId,'transition_committed',i+1,
      {sourceNodeVisitId:chain[i].native.nodeVisitId,targetNodeVisitId:chain[i+1].native.nodeVisitId,transitionDefinitionId})
  }
  forum('workflow_completed:'+root,'workflow_completed',2,{finalNodeVisitId:chain[2].native.nodeVisitId})
  for (const [activationId,{native,eventKey}] of active) {
    rows.push([{native:{...native,activationId},parents:[[null,eventKey]]},
      {event_key:'kick:'+activationId,outbox_kind:'EXECUTION_KICK',workflow_instance_id:root,
        payload:{workflowInstanceId:root,nodeVisitId:native.nodeVisitId,dispatchIntentId:activationId}}])
  }
  return {rows,expected}
}

test('absent queue rows remain independent obligations. Equal-size swaps do not reconcile',() => {
  const {rows,expected} = independent()
  assert.equal(expected().size,6)
  for (let i=-1;i<rows.length;i++) {
    const obligations = expected()
    rows.forEach((pair,j) => { if (i!==j) matchQueued(obligations,...pair) })
    assert.equal(obligations.size,i===-1?0:1)
  }
  for (const change of [
    r => { r[1] = r[0] },
    r => { r[1][1].payload.targetNodeVisitId = r[2][1].payload.targetNodeVisitId },
    r => { r[4][0].native.activationId = r[5][0].native.activationId },
    r => { r[4][1].payload.dispatchIntentId = r[5][1].payload.dispatchIntentId },
    r => { r[4][0].parents = r[5][0].parents },
  ]) {
    const obligations = expected()
    const edited = structuredClone(rows)
    change(edited)
    assert.throws(() => edited.forEach(pair => matchQueued(obligations,...pair)))
  }
})
