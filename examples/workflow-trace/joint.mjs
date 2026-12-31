/** Local E2 acceptance only. The preflight checks isolated, pinned inputs
 * before starting any service. Successful output follows verified cleanup. */
import { laboratory,safePosition } from './lab.mjs'
import { preflight } from './preflight.mjs'
import { joint } from './joint-run.mjs'
import { check, same } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'

let stage = 'preflight'
let report
let lab
let failure
let versions
let scenario
let observation
const startedAt = new Date().toISOString()
try {
  const options = preflight()
  scenario = options.scenario
  versions = options.provenance()
  lab = laboratory()
  report = await joint(lab,options,value => { stage = value },summary => { observation = summary })
  stage = 'versions'
  check(same(versions,options.provenance()), 'UNPAIRED_BUILD')
  report = { versions,...report }
} catch (error) { failure = { stage,...safePosition(error),observation } }
let cleanup = 'NOT_STARTED'
if (lab) {
  try { await lab.cleanup(); cleanup = 'CLEAN' }
  catch (error) { failure = { stage:'cleanup', ...safePosition(error), causes:error.causes, previous:failure }; cleanup = 'UNPROVEN' }
}
const endedAt = new Date().toISOString()
if (failure) process.exitCode = 1
console.log(JSON.stringify({ startedAt,endedAt,cleanup,live:false,
  ...(failure ? { accepted:false,scenario,versions,failure } : { accepted:true,...report }) }))
