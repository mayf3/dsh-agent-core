import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { verifyVisitChain, verifyExchange, verifyAttemptChain } from '../../src/workflow-trace-reader/facts.js'
import { hashBytes, TraceError } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

function chain(n) {
  const rows = []
  for (let i=0; i<n; i++) rows.push({
    eventType:i ? 'WORKFLOW_TRANSITION_COMMITTED' : 'INSTANCE_CREATED',
    eventId:randomUUID(),commandId:randomUUID(),nodeVisitId:randomUUID(),
    eventSequence:String(i+1),workflowStateVersion:String(i+1),
    sourceNodeVisitId:rows.at(-1)?.nodeVisitId ?? null,submissionId:i ? randomUUID() : null
  })
  return rows
}

test('variable visit count, including a repeated node with fresh visit and independent upper bound', () => {
  for (const n of [1,3,6,7,26]) verifyVisitChain(chain(n),String(n))
  const rows = chain(7)
  const reject = bad => assert.throws(() => verifyVisitChain(bad,'7'), TraceError)
  reject(rows.slice(0,-1))
  reject([...rows, ...chain(1)])
  for (const [key,value] of Object.entries({
    commandId:rows[1].commandId,eventId:rows[1].eventId,nodeVisitId:rows[1].nodeVisitId,
    sourceNodeVisitId:rows[1].nodeVisitId,submissionId:rows[1].submissionId,eventType:'INSTANCE_CREATED',
    workflowStateVersion:'2',eventSequence:'2'
  })) reject(rows.with(5,{...rows[5],[key]:value}))
  reject(rows.with(0,{...rows[0],sourceNodeVisitId:randomUUID()}))
  reject([])
})

test('physical attempts are contiguous within a turn, regardless of retry count', () => {
  const starts = []
  for (const [i,count] of [1,5,3].entries()) {
    for(let n=1;n<=count;n++) starts.push({
      step:String(i+1),attemptOrdinal:String(n),invocationId:randomUUID(),
      retryOf:n === 1 ? null : starts.at(-1).invocationId
    })
  }
  assert.equal(verifyAttemptChain(starts).size,9)
  const reject = bad => assert.throws(() => verifyAttemptChain(bad),TraceError)
  reject([])
  reject(starts.slice(1))
  reject(starts.toSpliced(3,1))
  reject(starts.with(2,{...starts[2],invocationId:starts[0].invocationId}))
  reject(starts.with(2,{...starts[2],retryOf:starts[0].invocationId}))
  reject(starts.with(6,{...starts[6],retryOf:starts[5].invocationId}))
  reject(starts.with(6,{...starts[6],step:'4'}))
  reject(starts.with(6,{...starts[6],attemptOrdinal:'2'}))
})

test('every physical send uses actual request and independent response bytes, even on HTTP failure', () => {
  const payload = Buffer.from('{"messages":[{"role":"user","content":"raw"}]}')
  const reply = Buffer.from('你好')
  const chunks = [{offset:'0',bytes:reply.subarray(0,2)},{offset:'2',bytes:reply.subarray(2)}]
  const fact = {request:hashBytes(payload),inputLength:String(payload.length),
    response:hashBytes(reply),outputLength:String(reply.length)}
  for(const status of ['200','400','429','500','502','503']) {
    assert.deepEqual(verifyExchange(payload,chunks,status,true,{...fact,status}),reply)
  }
  const observed = { ...fact,status:'200' }
  const reject = (body,parts,status='200',eof=true,side=observed) =>
    assert.throws(() => verifyExchange(body,parts,status,eof,side),TraceError)
  reject(Buffer.concat([payload,Buffer.from(' ')]),chunks)
  reject(payload,chunks,'200',false)
  reject(payload,chunks,null)
  reject(payload,chunks,'503')
  reject(payload,chunks,'200',true,null)
  reject(payload,chunks,'200',true,{...observed,inputLength:'0'})
  reject(payload,chunks,'200',true,{...observed,outputLength:'0'})
  reject(payload,[chunks[0]])
  reject(payload,[{offset:'0',bytes:Buffer.alloc(reply.length)}])
  reject(payload,[chunks[0],{...chunks[1],offset:'3'}])
  reject(payload,[{offset:'0',bytes:Buffer.alloc(2 * 1024 * 1024 + 1)}])
})
