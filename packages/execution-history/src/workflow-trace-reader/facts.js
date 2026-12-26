import { isDeepStrictEqual } from 'node:util'
import { check, array, unique, canonical, same, ordered } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { material } from './snapshots.js'

export function facts(source) {
  const list = [...source.events.values()]
  const select = (kind, stage) => list.filter(row => row.kind === kind && (!stage || row.stage === stage))
  function bytes(event, stage) {
    const part = one(event.objects, m => m.stage === stage)
    return material(source, part, 16 * 1024 * 1024)
  }
  const json = (e, stage) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes(e, stage)))
  return { bytes, json, list, select }
}

export const one = (rows, predicate) => array(rows.filter(predicate), 1)[0]
export const identical = (a,b) => check(isDeepStrictEqual(a,b), 'DIGEST_MISMATCH')
export const via = (row, source) => check(row.parents.some(p => same(source.eventKey,p[1])), 'INDEX_LAG')

export function bijection(rows, ids, value, key = canonical) {
  const left = rows.map(value)
  unique(ids, key)
  unique(left, key)
  check(same(ordered(left), ordered(ids)), 'INDEX_LAG')
  return unique(rows, v => key(value(v)))
}
export const byId = (rows, ids, value) => bijection(rows, ids, value, k => k)

export function subgraph(rows, predicate, ids, field) {
  return byId(rows.filter(predicate), ids, row => row.native[field])
}

export function requireMaterials(row, stages) {
  check(same(row.objects.map(o => o.stage), stages.split(' ').filter(Boolean)), 'INDEX_LAG')
}

export function controlCensus(source, expected) {
  const actual = source.manifest.partitions.map(({ streamId, writerEpoch, count, membersDigest }) =>
    ({ streamId, writerEpoch, count, membersDigest }))
  check(array(expected).length === source.producers.size && same(actual, expected), 'INDEX_LAG')
}
