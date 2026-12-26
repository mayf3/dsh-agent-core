/** CTR-WTI-011. Only after native reconciliation and seal checks.
 * The coordinator and the registered recipient compute these separately.
 * Raw references and ordered digests must stay inside the managed view. */
import { SOURCES, array, canonical, check, clone, digest, hash, ordered, ordinal, same, unique,
} from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { objectKey } from '../workflow-trace-reader/content.js'
import { verifyMemberOrder, verifyMembers } from '../workflow-trace-reader/snapshots.js'

const empty = Object.freeze({count:'0',digest:hash([])})
const keyOf = (stream,epoch) => canonical([stream,epoch])
const countOf = items => ({count:String(items.length),digest:hash(items)})

// This profile admits only a fully closed cut. No in-flight, excepted,
// conflicting or unresolved member may reach this point. An empty sealed
// partition is still a distinct group. Missing denominators are fatal.
function group(key, references, expected) {
  const fulfilled = countOf(references)
  check(same(expected,fulfilled),'INDEX_LAG')
  const sets = { expected,fulfilled,notApplicable:empty,inFlight:empty,
    unresolved:empty,unexpected:empty,conflicting:empty }
  return {key,sets,references}
}

function materials(id, source, add) {
  const { manifest, events, objects, memberProofs } = source
  const { closure } = manifest
  check(['protectedFromStart','admissionClosed','drained','fenced'].every(k=>closure[k] === true) &&
    array(manifest.gaps,0) && memberProofs.size === events.size,'OUTCOME_UNKNOWN')
  const parts = unique(array(manifest.partitions),p=>keyOf(p.streamId,p.writerEpoch))
  check(parts.size,'UNFENCED_ROUTE')
  const rows = new Map([...parts.keys()].map(k=>[k,[]]))
  const referenced = new Map()
  for (const [name,row] of events) {
    const {eventKey} = row
    check(id === eventKey[0] && name === canonical(eventKey))
    const list = rows.get(keyOf(eventKey[1],eventKey[2]))
    check(list,'UNFENCED_ROUTE')
    verifyMemberOrder(row,list.length,list.at(-1)?.[0],parts.get(keyOf(eventKey[1],eventKey[2])))
    const proof = memberProofs.get(name)
    check(proof && hash(row) === proof.recordDigest,'DIGEST_MISMATCH')
    list.push([eventKey,digest(proof.memberDigest)])
    for (const obj of row.objects) {
      const ref = objectKey(id,obj)
      const prior = referenced.get(ref)
      if (prior) check(same(prior,obj))
      else referenced.set(ref,obj)
    }
  }
  for (const [k,p] of parts) {
    const entries = rows.get(k)
    verifyMembers(entries,p)
    add(group(['PARTITION',id,p.streamId,p.writerEpoch],entries,{count:p.count,digest:p.membersDigest}))
  }
  // Every object named by a committed member must have exactly one verified
  // physical object, including a zero-byte one. De-duplicate only by full key.
  check(referenced.size === objects.size,'INDEX_LAG')
  const expected = new Map()
  const observed = new Map()
  let bytes = 0n
  function collect(map,obj) {
    const k = canonical([obj.classification,obj.stage])
    if (!map.has(k)) map.set(k,{key:['OBJECT',id,obj.classification,obj.stage],refs:[]})
    map.get(k).refs.push([obj.objectId,obj.sourceVersion,hash(obj)])
  }
  for (const obj of referenced.values()) collect(expected,obj)
  for (const [ref,{metadata:obj}] of objects) {
    check(ref === objectKey(id,obj) && referenced.has(ref) && same(referenced.get(ref),obj),'DIGEST_MISMATCH')
    collect(observed,obj)
    bytes += ordinal(obj.byteLength)
  }
  check(bytes === source.verifiedBytes && expected.size === observed.size,'DIGEST_MISMATCH')
  for (const [k,{key,refs}] of expected) {
    add(group(key,ordered(observed.get(k).refs),countOf(ordered(refs))))
  }
}

function transfers(root,id,source,pairs) {
  const actual = []
  for (const {send,receive,body} of pairs) {
    const from = [root,send.eventKey]
    const outgoing = {launchId:body.launchId,from,to:null,status:'SETTLED'}
    if (body.sender === id) actual.push(outgoing)
    if (id === 'svc' && body.recipient === id) actual.push({...outgoing,to:[root,receive.eventKey]})
  }
  const expected = array(source.manifest.obligations)
  unique(expected,item=>item.launchId)
  check(expected.every(item=>item.status === 'SETTLED'),'OUTCOME_UNKNOWN')
  return group(['OBLIGATION',id],ordered(actual),countOf(ordered(expected)))
}

export function accountForCut({root,sources}, edges, pairs) {
  const groups = []
  const parents = []
  for (const id of SOURCES) {
    const source = sources[id]
    materials(id,source,item=>groups.push(item))
    for (const row of source.events.values()) parents.push(...row.parents)
    groups.push(transfers(root,id,source,pairs))
  }
  unique(edges)
  groups.push(group(['EDGE'],ordered(edges),countOf(ordered(parents))))
  unique(groups,g=>canonical(g.key))
  const summary = ordered(groups.map(({key,sets})=>[key,sets]))
  const totals = { partitions:0,objectGroups:0,obligations:0 }
  for (const [key,sets] of summary) {
    if (key[0] === 'PARTITION') totals.partitions++
    if (key[0] === 'OBJECT') totals.objectGroups++
    if (key[0] === 'OBLIGATION') totals.obligations+=Number(sets.fulfilled.count)
  }
  const accounting = Object.fromEntries(Object.entries(totals).map(([k,v])=>[k,String(v)]))
  // A member is identified by its source group and exact reference. The
  // order for a partition is numeric stream order, never textual key order.
  function bind(live) {
    return function* evidence() {
      live()
      for (const {key,sets,references} of groups) {
        live()
        yield Object.freeze({key:clone(key),sets:clone(sets),
          *members(bucket) {
            live()
            check(typeof bucket === 'string' && Object.hasOwn(sets,bucket))
            if (bucket !== 'expected' && bucket !== 'fulfilled') return
            for (const ref of references) {
              live()
              yield clone(ref)
            }
          },
        })
      }
    }
  }
  const sizes = {edges:String(edges.length),handoffs:String(pairs.length)}
  for (const [field,key] of [['members','events'],['objects','objects']]) {
    sizes[field] = String(SOURCES.reduce((n,id)=>n+sources[id][key].size,0))
  }
  sizes.bytes = String(SOURCES.reduce((n,id)=>n+sources[id].verifiedBytes,0n))
  return Object.freeze({accounting,sizes,digest:hash([root,summary]),bind})
}

// Walk the same private iterators exposed to a registered analyst before
// signing. A correct summary is not enough if a reference was dropped.
export function verifyEvidenceView(view) {
  const rows = []
  const sizes = {PARTITION:0,OBJECT:0,EDGE:0,OBLIGATION:0}
  for (const item of view.evidence()) {
    const {key,sets} = item
    check(Object.hasOwn(sizes,key[0]))
    for (const [name,commitment] of Object.entries(sets)) {
      const values = [...item.members(name)]
      check(same(countOf(values),commitment),'DIGEST_MISMATCH')
      if (name === 'fulfilled') sizes[key[0]] += values.length
    }
    rows.push([key,sets])
  }
  const {coverage,root,evidenceDigest} = view.manifest
  check(hash([root,ordered(rows)]) === evidenceDigest && String(sizes.PARTITION) === coverage.members &&
    String(sizes.OBJECT) === coverage.objects && String(sizes.EDGE) === coverage.edges &&
    String(sizes.OBLIGATION) === coverage.accounting.obligations,'INDEX_LAG')
}
