// Additional constraints of the local fault injector and controlled model.
// A matching fault script alone never certifies any native trace.
import { array, check, unique } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

export function isolatedModelPlan(build,{defer,transcript,offset}) {
  unique(array(build.failures))
  const steps = build.retryDelayMs ? 5 : transcript ? 2 * build.tasks : build.tasks === 5 ? 10 : 4
  check(build.failures.every(k => Number.isInteger(k) && k >= 1 && k <= steps))
  return (defer ? [1] : [1,2]).flatMap(step =>
    build.failures.includes(offset+step) ? [[step,1,'503'],[step,2,'200']] : [[step,1,'200']])
}

export function isolatedResponse(status,raw) {
  if (status === '200') return true
  check(status === '503' && JSON.parse(raw).error.message === 'retry once')
  return false
}
