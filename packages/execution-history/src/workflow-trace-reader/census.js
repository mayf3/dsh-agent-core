import { isDeepStrictEqual } from 'node:util'
import { array, canonical, check, ordinal, SOURCES, unique } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

/** Report the actual comparison unit. A missing partition with a thousand
 * members is one missing partition. Never guess which of its rows were lost. */
export function compareSet(expected,observed,key) {
  const keys = row => canonical(key(row))
  const left = unique(expected,keys)
  const right = unique(observed,keys)
  let missing = 0
  let unexpected = 0
  let conflicting = 0
  for (const [id,item] of left) {
    if (!right.has(id)) missing++
    else if (!isDeepStrictEqual(right.get(id),item)) conflicting++
  }
  for (const id of right.keys()) if (!left.has(id)) unexpected++
  return {expected:String(left.size),observed:String(right.size),
    missing:String(missing),unexpected:String(unexpected),conflicting:String(conflicting)}
}

function partition({streamId,writerEpoch,count,membersDigest}) {
  return {streamId,writerEpoch,count,membersDigest}
}

function reconcile(sourceId,source,original,harness,svc) {
  const rows = [...source.events.values()]
  const members = String(rows.length)
  const common = {sourceId,members}
  if (sourceId === 'core') {
    return {...common,unit:'EVENT',...compareSet(original.events,rows,row => row.eventKey)}
  }
  if (sourceId === 'harness') {
    const expected = harness.streams.flatMap(s => s.objects.map((object,i) =>
      [['harness',s.streamId,'1',String(i+1),'0'],object]))
    const observed = rows.map(({eventKey,kind,stage,native,objects}) => {
      const [{byteLength,sha256}] = array(objects,1)
      return [eventKey,{kind,stage,invocationId:native.invocationId,byteLength,sha256}]
    })
    return {...common,unit:'NATIVE_OBJECT',...compareSet(expected,observed,item=>item[0])}
  }
  check(sourceId === 'svc')
  const actual = source.manifest.partitions.map(partition)
  return {...common,unit:'PARTITION',...compareSet(svc.census,actual,p=>[p.streamId,p.writerEpoch])}
}

export function verifyCensus(rows,sources) {
  array(rows,SOURCES.length)
  for (const [index,id] of SOURCES.entries()) {
    const row = rows[index]
    const source = sources[id]
    const partitions = source.manifest.partitions
    const members = partitions.reduce((n,p) => n+ordinal(p.count),0n)
    check(row.sourceId === id && row.unit === ['EVENT','NATIVE_OBJECT','PARTITION'][index] &&
      ordinal(row.members) === members && String(source.events.size) === row.members &&
      row.expected === row.observed && row.observed === (id === 'svc' ? String(partitions.length) : row.members) &&
      row.missing === '0' && row.unexpected === '0' && row.conflicting === '0','INDEX_LAG')
  }
}

export function differences(sources,original,{harnessCheckpoint,svcCheckpoint}) {
  const rows = SOURCES.map(id=>reconcile(id,sources[id],original,harnessCheckpoint,svcCheckpoint))
  verifyCensus(rows,sources)
  return rows
}
