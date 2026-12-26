import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { realpathSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { observeJournal } from '../../../production-runtime/src/workflow/trace-source/journal.js'
import { journalState } from '../../../production-runtime/src/workflow/trace-source/journal-state.js'
import { hashBytes } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { recoverFrames } from '../../../production-runtime/src/workflow/trace-source/storage.js'

// Crash a disposable writer without running any of its shutdown handlers.
// The parent receives only independent progress points. A separate synthetic
// target records each invocation, and WEC's file is never repaired on read.
const helper = String.raw`
  import { randomUUID } from 'node:crypto'
  import { writeFileSync,appendFileSync } from 'node:fs'
  import { join } from 'node:path'
  import { createJournal } from './journal.js'
  import { createPrivate,localWatermark } from './storage.js'
  import { createSigner } from '../../../../broker/src/capabilities/workflow/trace-wire/trust.js'
  import { hashBytes } from '../../../../broker/src/capabilities/workflow/trace-wire/wire.js'

  const [base,at] = process.argv.slice(1)
  const epoch = randomUUID()
  const control = localWatermark(createPrivate(join(base,'control')),epoch)
  const stop = stage => { if (at === stage) process.exit(92) }
  const journal = createJournal({
    dir:createPrivate(join(base,'journal')),epoch,tenantId:'one',environmentId:'lab',streamId:randomUUID(),
    version:'test',capacity:1e6,expiresAt:Date.now()+6e4,current:id=>id===epoch,
    watermark:{read:control.read,record(point) {
      control.record(point)
      writeFileSync(1,JSON.stringify(point)+'\n')
      stop('point-'+point.count)
      return true
    }},
    routes:()=>true,signer:createSigner('HANDOFF'),admitBytes:()=>true,requireStart:()=>Date.now()+6e4,
  })
  const call = journal.reserve({ recipient:'svc',routeId:'POST /internal/v1/workflow-instances',
    operationId:'create',actorPrincipalId:randomUUID(),bytes:Buffer.from('{}') })
  call.start()
  appendFileSync(join(base,'target'),'1',{mode:0o600,flush:true})
  stop('effect')
  const workflowInstanceId = randomUUID()
  journal.bind(call.launchId,workflowInstanceId)
  call.settle({outcome:'RECEIVED',response:{workflowInstanceId},statusCode:201})
  const id = randomUUID()
  const nodeVisitId = randomUUID()
  const bytes = Buffer.from(JSON.stringify({workflowInstanceId,nodeVisitId})+'\n')
  journal.append({type:'WAL_READY',id,digest:hashBytes(bytes),nodeVisitId,attemptId:null})
  appendFileSync(join(base,'wal'),bytes,{mode:0o600,flush:true})
  stop('wal')
  const eventKey = journal.event({kind:'EXECUTION',stage:'LEDGER',
    native:{recordId:id,nodeVisitId},materials:[{stage:'LEDGER',bytes}]})
  journal.append({type:'WAL_COMMIT',id,eventKey})
  journal.fence({ledgerDigest:hashBytes(bytes)})
`

function run(t,stage) {
  const base = mkdtempSync(join(realpathSync(tmpdir()),'wti-loss-'))
  t.after(() => rmSync(base,{recursive:true,force:true}))
  const child = spawnSync(process.execPath,['--input-type=module','--eval',helper,base,stage],{
    env:{},cwd:new URL('../../../production-runtime/src/workflow/trace-source/',import.meta.url),encoding:'utf8',timeout:10000,
  })
  assert.equal(child.status,stage==='end'?0:92,child.stderr)
  const points = child.stdout.trim().split('\n').map(line => JSON.parse(line))
  const point = points.at(-1)
  const dir = join(base,'journal')
  const control = join(base,'control')
  const segment = join(dir,'segment')
  const anchor = join(control,'anchor-'+point.epoch)
  const observe = () => observeJournal(dir,point,control)
  const files = () => ['target','wal',segment,anchor].map((name,i) => {
    try {return hashBytes(readFileSync(i<2?join(base,name):name))}
    catch (error) {if (error.code === 'ENOENT') return null; throw error}
  })
  return {observe,files,points,point,segment,anchor,control,dir}
}

test('cold replay at every progress point only closes a fully committed cut and sends nothing', t => {
  const full = run(t,'end')
  assert.equal(full.observe().closed,true)
  const frames = recoverFrames(full.segment,full.point,full.control)
  assert.equal(frames.length,14)
  for (const stage of [...full.points.map(p=>'point-'+p.count),'effect','wal']) {
    const {observe,files,point} = run(t,stage)
    const before = files()
    const sent = stage === 'effect' || point.count >= 6
    assert.equal(before[0],sent?hashBytes('1'):null,stage)
    assert.equal(Boolean(before[1]),stage === 'wal' || point.count >= 11,stage)
    for (let n = 0;n < 2;n++) {
      const observed = observe()
      assert.equal(observed.closed,point.count === frames.length,stage)
      assert.equal(observed.pending,Number((point.count >= 2 && point.count < 9) ||
        (point.count >= 10 && point.count < 12)),stage)
    }
    assert.deepEqual(files(),before)
  }
})

test('cold replay requires an exact control log and independently pinned history, including older progress',t => {
  const {anchor,points,dir,control,observe} = run(t,'end')
  assert.throws(()=>observeJournal(dir,points.at(-2),control),/INDEX_LAG/)
  const original = readFileSync(anchor)
  const changed = Buffer.from(original)
  changed[45] ^= 1
  for (const bad of [changed,original.subarray(0,-1),Buffer.concat([original,original])]) {
    writeFileSync(anchor,bad)
    assert.throws(observe)
    assert.deepEqual(readFileSync(anchor),bad)
  }
})

test('ordered and digest-linked reservations cannot be closed by a different receipt or a missing WAL commit',t => {
  const {segment,point,control} = run(t,'end')
  const items = recoverFrames(segment,point,control).map(r=>r.data)
  const replay = frames => {
    const state = journalState()
    for (const row of frames) state.add(row)
    assert.equal(state.closed(),true)
  }
  replay(items)
  for (const idx of [1,2,3,4,5,6,7,8,9,10,11,12]) {
    assert.throws(()=>replay(items.filter((_,n)=>n!==idx)))
    assert.throws(()=>replay(items.flatMap((r,n)=>n===idx?[r,r]:[r])))
  }
  for (const mutate of [
    a=>a[1].inputDigest = hashBytes('other'), a=>a[4].type = 'UNKNOWN',
    a=>a[6].responseDigest = hashBytes('other'), a=>a[8].eventKey = a[2].record.eventKey,
    a=>a[9].digest = hashBytes('other'), a=>a[9].attemptId = 'another',
    a=>a[9].nodeVisitId = a[9].id, a=>a[11].eventKey = a[7].record.eventKey,
    a=>a[13].nativeDigest = hashBytes('other'), a=>a.push({type:'BEGIN'}),
  ]) {
    const altered = structuredClone(items)
    mutate(altered)
    assert.throws(()=>replay(altered))
  }
})
