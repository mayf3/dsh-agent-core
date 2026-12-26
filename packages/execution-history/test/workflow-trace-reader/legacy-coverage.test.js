import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { buildFixtureRoot, destroyFixtureRoot, fakeSvcRequest, WF_ID } from '../fixtures.js'
import { legacyHistory } from '../../src/workflow-trace-reader/legacy.js'

// Exercise the real self projection with a bounded in-memory Svc peer.
function setup(t,{events=2,submissions=1,cursor=null,sessions=1,large=false,allow=()=>true,other=false}={}) {
  const fixture=buildFixtureRoot()
  t.after(() => destroyFixtureRoot(fixture))
  const {paths,agtAMainFile}=fixture
  if (large) appendFileSync(agtAMainFile,'x'.repeat(8*1024*1024)+'\n')
  if (sessions>1) {
    const source=readFileSync(agtAMainFile,'utf8')
    for (let i=1;i<sessions;i++) {
      const path=join(dirname(dirname(agtAMainFile)),'clone-'+i)
      mkdirSync(path)
      writeFileSync(join(path,'session.jsonl'),source.replace('"id":"main"','"id":"clone-'+i+'"'))
    }
  }
  const visible=fakeSvcRequest()
  let submissionReads=0
  async function svcRequest(id,req) {
    assert.equal(id,'agt_a')
    assert.equal(req.method,'GET')
    if (req.path.endsWith('/submissions')) {
      submissionReads++
      assert.deepEqual(req.query,{limit:'50'})
      const items=Array.from({length:Math.min(submissions,50)},(_,i)=>({payload:'private-'+i}))
      if (cursor && items.length) Object.assign(items.at(-1),{
        submission_id:other ? randomUUID() : cursor.id, created_at:cursor.created_at,
      })
      return {ok:true,body:{items,next_cursor:cursor}}
    }
    if (!req.path.endsWith('/timeline')) return visible(id,req)
    const start=Number(req.query.after||0)
    const end=Math.min(start+Number(req.query.limit),events)
    const items=Array.from({length:end-start},(_,i)=>({
      eventSequence:start+i+1,eventType:'WORKFLOW_TRANSITION_COMMITTED',
      createdAt:new Date(1800000000000+start+i).toISOString(),commandId:'cmd-'+(start+i)}))
    return {ok:true,body:{items,next_cursor:end<events ? end : null}}
  }
  const read=legacyHistory({agentId:'agt_a',paths,svcRequest,authorize:allow})
  return {read:()=>read({workflowInstanceId:WF_ID}),submissionReads:()=>submissionReads}
}

function limited(result) {
  assert.equal(result.coverage.complete,false)
  assert.equal(result.coverage.denominatorKnown,false)
  assert.equal(result.coverage.verifiedThroughCut,false)
  assert.equal(result.coverage.mode,'BEST_EFFORT')
  assert.ok(result.coverage.gaps.includes('LEGACY_UNSEALED'))
  assert.doesNotMatch(JSON.stringify(result),/private|agt_a|sub-[0-9]|next_cursor|workflowInstanceId|\.jsonl/)
}

test('legacy adapter keeps an underlying PARTIAL verdict even when the journal source says OK', async t => {
  const result=await setup(t,{large:true}).read()
  limited(result)
  assert.ok(result.coverage.gaps.includes('SOURCE_UNAVAILABLE'))
})

test('a visible session ceiling does not assert a hidden thirteenth session', async t => {
  const boundary=await setup(t,{sessions:12}).read()
  const beyond=await setup(t,{sessions:14}).read()
  for (const result of [boundary,beyond]) {
    limited(result)
    assert.equal(result.observations.filter(e=>e.kind==='session_view').length,12)
    assert.deepEqual(result.coverage.limitsReached,['SESSION_VIEWS'])
    assert.deepEqual(result.coverage.gaps,['LEGACY_UNSEALED'])
  }
  assert.deepEqual(boundary.coverage,beyond.coverage)
})

test('an explicit remaining submission page makes truncation visible without forwarding identifiers', async t => {
  const cursor={id:randomUUID(),created_at:'2026-12-25T12:00:00Z'}
  const base=await setup(t,{submissions:50}).read()
  const page=setup(t,{submissions:51,cursor})
  const next=await page.read()
  for (const result of [base,next]) {
    limited(result)
    assert.deepEqual(result.coverage.limitsReached,['SUBMISSIONS'])
  }
  assert.equal(page.submissionReads(),1)
  assert.ok(!base.coverage.gaps.includes('TRUNCATED'))
  assert.ok(next.coverage.gaps.includes('TRUNCATED'))
  assert.ok(!JSON.stringify(next).includes(cursor.id))
})

test('a stale or malformed cursor never proves the existence of another submission', async t => {
  const cursor={id:randomUUID(),created_at:'2026-12-25T12:00:00Z'}
  for (const options of [{other:true},{submissions:1},{cursor:{}},{cursor:{...cursor,created_at:'2026-02-31T12:00:00Z'}}]) {
    const result=await setup(t,{submissions:51,cursor,...options}).read()
    limited(result)
    assert.ok(result.coverage.gaps.includes('SOURCE_UNAVAILABLE'))
    assert.ok(!result.coverage.gaps.includes('TRUNCATED'))
  }
})

test('report pagination and upstream event truncation stay distinct across all pages', async t => {
  const normal=await setup(t,{events:201}).read()
  const full=await setup(t,{events:2000}).read()
  const cut=await setup(t,{events:2001}).read()
  for (const result of [normal,full,cut]) limited(result)
  assert.deepEqual(normal.coverage.limitsReached,[])
  assert.equal(normal.observations.filter(e=>e.source==='svc_timeline').length,201)
  assert.equal(cut.observations.filter(e=>e.source==='svc_timeline').length,2000)
  assert.deepEqual(full.coverage.limitsReached,['TIMELINE_EVENTS'])
  assert.deepEqual(cut.coverage.limitsReached,full.coverage.limitsReached)
  assert.ok(!full.coverage.gaps.includes('TRUNCATED'))
  assert.ok(cut.coverage.gaps.includes('TRUNCATED'))
})

test('revocation between EH report pages stops the same viewer before a second request', async t => {
  let checks=0
  const query=setup(t,{events:201,allow:()=>++checks===1})
  await assert.rejects(query.read(),/NOT_FOUND_OR_DENIED/)
  assert.equal(query.submissionReads(),1)
})
