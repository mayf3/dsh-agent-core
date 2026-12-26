/** Offline differential checks. Synthetic gate inputs start at the boundary
 * *after* native validation. They do not reproduce anyone's ticket, signed
 * envelope, manifest or grant. Only decisions and synthetic labels leave this run. */
import { windows } from './windows.mjs'
import { projections } from './projection.mjs'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { SOURCES, TraceError, canonical, check, hash }
  from '../../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { createSigner, createTrust }
  from '../../../packages/broker/src/capabilities/workflow/trace-wire/trust.js'
import { compareSet } from '../../../packages/execution-history/src/workflow-trace-reader/census.js'
import { verifyGraph } from '../../../packages/execution-history/src/workflow-trace-reader/graph.js'
import { receiptBody } from '../../../packages/execution-history/src/workflow-trace-reader/recipient.js'
import { requirePending, deliveredTrace } from '../../../packages/execution-history/src/workflow-trace-consumer/verdict.js'

function bit(fn) {
  try { return fn() === true ? '1' : '0' }
  catch (e) {
    if (!(e instanceof TraceError)) throw e
    return '0'
  }
}

function inventories() {
  // Each base-4 digit encodes one key and one value. Enumeration is
  // independent of Lean's recursive product, including the empty list.
  const rows = []
  for (let n = 0; n <= 3; n++) {
    for (let i = 0; i < 4 ** n; i++) {
      rows.push(Array.from({length:n}, (_,j) => {
        const shift = (n-j-1)*2
        return [(i >> (shift+1)) & 1, (i >> shift) & 1]
      }))
    }
  }
  return rows.map(a => rows.map(b => bit(() => {
    const d = compareSet(a,b,row => row[0])
    return d.missing === '0' && d.unexpected === '0' && d.conflicting === '0'
  })).join('')).join('')
}

function graphs() {
  const root = ['lab','tenant',randomUUID(),'1']
  const keys = [1,2,3].map(i => ['core','test','1',String(i),'0'])
  return Array.from({length:512}, (_,mask) => bit(() => {
    const sources = Object.fromEntries(SOURCES.map(k => [k,{events:new Map()}]))
    const next = [0,0,0]
    for (const [i,key] of keys.entries()) {
      const parents = []
      for (const [j,from] of keys.entries()) {
        if (mask & (1 << (j*3+i))) parents.push([root,from,root,key,'CAUSE',null,null,String(next[j]++)])
      }
      const native = {recordId:String(i),recordVersion:'1'}
      const kind = i === 0 ? 'ORIGIN' : 'EXECUTION'
      const stage = i === 0 ? 'ACCEPTED' : 'LEDGER'
      sources.core.events.set(canonical(key),{root,eventKey:key,kind,stage,parents,native,handoff:null,objects:[]})
    }
    return verifyGraph({root,sources}).nodes.size === 3
  })).join('')
}

const signer = createSigner('RECEIPT')
const expiresAt = Date.now() + 60_000
const trust = createTrust({keys:{receiver:{RECEIPT:signer.publicKey}},generation:'1',
  tenantId:'lab',environmentId:'local',notBefore:0,expiresAt,active:() => true})

function checkRelease({pending,seal}) {
  const scope = {actorPrincipalId:randomUUID(),authEpoch:randomUUID(),deliveryId:randomUUID(),
    recipient:'managed',view:'FULL'}
  const root = ['lab','local',randomUUID(),'1']
  const deadline = seal.unexpired ? expiresAt : 1
  const manifest = {root,snapshotId:hash(root),expiresAt:String(deadline),evidenceDigest:hash('test'),coverage:pending}
  const sources = Object.fromEntries(SOURCES.map((id,i) => [id,{pages:{length:i ? 1 : seal.boundPages-2}}]))
  const state = {manifest,cut:{sources},manifestDigest:hash(manifest),
    snapshotId:manifest.snapshotId,expiresAt:deadline}
  const selected = {workflowInstanceId:root[2]}
  let stored = false
  const grant = {scope,selected,active:() => stored ? seal.authorizedAfter : seal.authorizedBefore,
    beforeSeal:() => check(!stored || seal.authorizedAfter)}
  requirePending(pending)
  const body = receiptBody(scope,manifest,state.manifestDigest,randomUUID())
  body.EOF = seal.eof
  body.verifiedMembers = String(seal.verifiedMembers)
  body.verifiedBytes = String(seal.verifiedBytes)
  // Even if the receipt itself verifies, the binding to this delivery matters.
  if (!seal.bound) body[seal.mismatch] = randomUUID()
  const envelope = signer.sign(body)
  const consumed = new Set()
  if (seal.spentReceipt) consumed.add(body.receiptId)
  if (seal.spentDelivery) consumed.add(scope.deliveryId)
  const audit = {writeAudit:() => { stored = true; return seal.audit }}
  const receiver = {available:() => seal.available}
  const result = deliveredTrace({grant,state},envelope,consumed,seal.actualPages,{trust,receiver,audit})
  return result.complete === true && result.coverage.complete === true && result.delivery === 'VERIFIED' && stored
}

const input = JSON.parse(readFileSync(0,'utf8'))
const probes = input.probes.map(item => bit(() => checkRelease(item))).join('')
process.stdout.write(JSON.stringify({census:inventories(),graph:graphs(),gate:probes,
  windows:await windows(input.windows),projections:projections()}))
