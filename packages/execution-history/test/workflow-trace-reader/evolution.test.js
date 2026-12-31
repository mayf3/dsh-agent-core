import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { deriveRoute, exactTape, verifyOperations, verifyModelResults } from '../../src/workflow-trace-validation/conservation.js'
import { verifyEventMaterials } from '../../src/workflow-trace-reader/verify-svc.js'
import { TraceError } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

test('an ordered tape compares all values under distinct keys even if counts agree', () => {
  const tape = Array.from({length:256},(_,i) => [[i,1],{byte:i}])
  assert.ok(exactTape(tape,structuredClone(tape)))
  for (const bad of [tape.slice(1),tape.slice(0,-1),tape.toReversed(),tape.with(55,tape[99]),
    tape.with(0,[[0,1],{byte:2}]),[...tape,tape[1]]]) assert.equal(exactTape(tape,bad),false)
  assert.equal(exactTape([tape[1],tape[1]],[tape[1],tape[1]]),false)
})

test('a graph can revisit nodes and edges without authorizing an arbitrary definition', () => {
  const id = randomUUID()
  const nodes = Array.from({length:4},(_,order_index) => ({
    order_index,node_id:randomUUID(),node_type:order_index === 3 ? 'TERMINAL':'TASK',
    definition_version_id:id,assignee_ref_type:'FIXED_PRINCIPAL',fixed_principal_id:randomUUID(),
  }))
  const transitions = [[0,1],[1,2],[2,1],[2,3]].map(([a,b]) => ({
    transition_id:randomUUID(),source_node_id:nodes[a].node_id,target_node_id:nodes[b].node_id,
    definition_version_id:id,transition_effect:a>b?'RETURN':'ADVANCE',
  }))
  const graph = {version:{definition_version_id:id},nodes,transitions}
  const route = [0,1,2,1,2,1,2,1,3].map(i=>transitions[i].transition_id)
  const visits = [0,1,2,1,2,1,2,1,2,3]
  const owners = visits.slice(0,-1).map(i => nodes[i].fixed_principal_id)
  const read = (r,o=owners) => deriveRoute(id,graph,r,o)
  assert.deepEqual(read(route),visits.map(i=>nodes[i].node_id))
  assert.throws(()=>read(route.with(4,route[3])),TraceError)
  assert.throws(()=>read(route,owners.with(3,randomUUID())),TraceError)
  assert.throws(()=>read(route.slice(0,-1),owners.slice(0,-1)),TraceError)
  graph.transitions[2].transition_effect = 'UNCLASSIFIED'
  assert.throws(()=>read(route),TraceError)
})

test('physical retry chain admits varied observed failures, never unknown or cross-operation success', () => {
  const calls = []
  const frames = []
  const operationId = randomUUID()
  for (const [i,status] of ['429','500','502','503','200'].entries()) {
    const native = {step:'1',retryOf:frames.at(-1)?.invocationId ?? null,invocationId:randomUUID()}
    calls.push({status,request:'bytes',native})
    frames.push({...native,operationId,senderKey:[i],attemptOrdinal:String(i+1),inputDigest:'digest',routeId:'send'})
  }
  verifyModelResults(calls)
  assert.equal(verifyOperations(frames).size,1)
  for (const bad of [calls.slice(0,-1),calls.with(2,{...calls[2],request:'changed'}),
    calls.with(1,{...calls[1],status:'200'}),calls.with(0,{...calls[0],status:null})]) {
    assert.throws(()=>verifyModelResults(bad),TraceError)
  }
  for (const key of ['operationId','retryOf','attemptOrdinal','inputDigest','routeId']) {
    assert.throws(()=>verifyOperations(frames.with(2,{...frames[2],[key]:randomUUID()})),TraceError)
  }
})

test('source v2 requires one birth custody credit, only at creation', () => {
  const root = randomUUID()
  const material = {workflow_instance_id:root,remaining:2,human_reset_at:null,resumed_visit_id:null,resumed_at:null}
  const objects = 'EVENT INSTANCE DEFINITION CONTEXT CUSTODY_BIRTH'.split(' ').map(stage=>({stage,sourceVersion:'1'}))
  const read = (o=objects,i=0,m=material,v='2') => verifyEventMaterials({json:()=>m},{objects:o},root,i,v)
  read()
  read(objects.slice(0,4),1)
  for (const wrong of [{remaining:1},{resumed_at:1},{workflow_instance_id:randomUUID()},{extra:true}]) {
    assert.throws(()=>read(objects,0,{...material,...wrong}),TraceError)
  }
  assert.throws(()=>read(objects,1),TraceError)
  assert.throws(()=>read(objects.slice(0,4)),TraceError)
  assert.throws(()=>read([...objects,objects[4]]),TraceError)
  assert.throws(()=>read(objects,0,material,'1'),TraceError)
  assert.throws(()=>read(objects.with(4,{...objects[4],sourceVersion:'2'})),TraceError)
})
