import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { bundle } from '../../src/workflow-trace-reader/bundle.js'
import { taskCount, actorFor } from '../../src/workflow-trace-reader/facts.js'

function setup() {
  const agents = [0,1].map(() => ({principalId:randomUUID(),agentId:randomUUID(),sessionId:'main'}))
  const edges = Array.from({length:11},() => randomUUID())
  return {agents,edges,profile:'AuthorReturn',fixture:'AuthorReview',model:{tasks:6},svc:{},
    graphDigest:'a'.repeat(64),transitions:[0,1,2,3,5,6].map(i => edges[i])}
}

test('two identities, six obligations, and one review on the pinned return path', () => {
  const record = setup()
  assert.equal(taskCount(record),6)
  assert.deepEqual([0,1,2,3,4,5].map(i => record.agents.indexOf(actorFor(record,i))),[0,0,0,0,1,0])
  assert.throws(() => actorFor(record,6))
  for (const mutate of [
    r => r.agents[1].principalId = r.agents[0].principalId,
    r => r.agents[1].agentId = r.agents[0].agentId,
    r => r.edges[7] = r.edges[6],
    r => r.profile = 'AuthorReview',
    r => r.transitions[4] = r.edges[4],
    r => r.model.tasks = 5,
  ]) {
    const other = structuredClone(record)
    mutate(other)
    assert.throws(() => taskCount(other))
  }
})

test('a new Visit keeps the same native session but resets the attempt generation', () => {
  const order = ['a','a','a','a','b','a']
  const participants = order.map((agentId,i) => ({
    agentId,actorPrincipalId:agentId,sessionId:'main',trajectoryEpoch:agentId+'-epoch',
    nodeVisitId:'visit'+i,dispatchIntentId:'intent'+i,
    turns:[{generation:'1',turn:String(order.slice(0,i+1).filter(k => k === agentId).length),
      attemptId:'attempt'+i,turnExecutionId:'turn'+i}],
  }))
  const view = bundle({participants},{},() => {})
  const sessions = [...view.sessions()]
  assert.equal(sessions.length,2)
  assert.deepEqual([...sessions[0].attempts()].map(t => t.nodeVisitId),[0,1,2,3,5].map(i => 'visit'+i))
  const last = [...sessions[0].attempts()].at(-1)
  assert.equal(last.turn,'5')
  assert.equal(last.generation,'1')
  assert.equal(last.dispatchIntentId,'intent5')
  assert.equal([...sessions[1].attempts()][0].nodeVisitId,'visit4')
  participants[4].trajectoryEpoch = participants[0].trajectoryEpoch
  assert.throws(() => [...view.sessions()])
})

import { verifyDeliveryTotals } from '../../src/workflow-trace-reader/delivery.js'
test('receipt measures native streams independently from Visits and generations', () => {
  const sessions = ['a','b'].map(agentId => ({
    agentId,sessionId:'main',streamId:'stream'+agentId,trajectoryEpoch:'epoch'+agentId,
  }))
  const participants = [0,0,0,0,1,0].map((s,i) => ({
    ...sessions[s],nodeVisitId:'visit'+i,turns:[{}],
  }))
  const counts = {sessions:'2',sessionRows:'500',workflowAttempts:'6',submissionTraces:'6'}
  const witnesses = {permits:{sessions},harnessCheckpoint:{streams:structuredClone(sessions)},
    svcCheckpoint:{submissionIds:participants.map(p=>p.nodeVisitId)}}
  const verify = () => verifyDeliveryTotals(counts,participants,witnesses)
  verify()
  for (const field of ['sessions','workflowAttempts','submissionTraces']) {
    assert.throws(() => verifyDeliveryTotals({...counts,[field]:'5'},participants,witnesses))
  }
  participants[0].turns.push({})
  assert.throws(verify)
  counts.workflowAttempts = '7'
  verify()
  ;[witnesses.harnessCheckpoint.streams[0].agentId,witnesses.harnessCheckpoint.streams[1].agentId] = ['b','a']
  assert.throws(verify)
  witnesses.harnessCheckpoint.streams = structuredClone(sessions)
  participants[1].nodeVisitId = participants[0].nodeVisitId
  assert.throws(verify)
})
