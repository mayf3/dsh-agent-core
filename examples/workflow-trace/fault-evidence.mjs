/** Additional observations for the synthetic lab only. No authorization,
 * payload, model text, exception string or business identifier goes to stdout. */
import { check, digest, hashBytes, same, uuid, unique } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { providerReply } from '../../packages/execution-history/src/workflow-trace-reader/verify-model.js'

export function schedule(failures, exhaust, retryDelayMs, tasks = 2) {
  check(tasks === 2 || ([5,6].includes(tasks) && retryDelayMs === undefined && !exhaust))
  if (retryDelayMs !== undefined) {
    check(!exhaust && [1500,60_000].includes(retryDelayMs) && same(failures,[1,2]))
    return [503,200,503,200,200,200,200]
  }
  check(typeof exhaust === 'boolean' && Array.isArray(failures) &&
    new Set(failures).size === failures.length && failures.every(n => Number.isSafeInteger(n) && n >= 1 && n <= tasks * 2))
  if (exhaust) {
    check(failures.length === 1 && [1,4].includes(failures[0]))
    return [...Array(failures[0]-1).fill(200),503,503]
  }
  return Array.from({length:tasks * 2},(_,i)=>i+1).flatMap(step => failures.includes(step) ? [503,200] : [200])
}

// Compare only with the issued synthetic instruction. This diagnostic is
// not a second tool policy or a proof of model or transport completeness.
export function replyClass(doc, data) {
  try {
    const reply = providerReply(data)
    const continued = doc.messages.at(-1)?.role === 'tool'
    if (reply.finish === 'stop') return continued ? 'FINAL_TEXT' : 'TEXT_BEFORE_TOOL'
    if (continued) return 'ADDITIONAL_TOOL'
    const {content} = doc.messages.findLast(m => m.role === 'user')
    const prompt = typeof content === 'string' ? content : content.map(p => p.text).join('')
    const line = prompt.split('\n').find(s => s.startsWith('{"operation":"transition",'))
    if (!line) return 'NO_COMPARISON'
    const got = JSON.parse(reply.args)
    const issued = JSON.parse(line)
    if (same(got,issued)) return 'MATCH'
    const keys = ['operation','workflowInstanceId','transitionDefinitionId','expectedWorkflowStateVersion','submissionPayload']
    if (!same(Object.keys(issued).sort(),[...keys].sort())) return 'MISMATCH'
    if (!got || typeof got !== 'object' || !same(Object.keys(got).sort(),[...keys].sort())) return 'MISMATCH_FIELDS'
    const wrong = keys.filter(k => !same(got[k],issued[k]))
    return wrong.length === 1 ? ['MISMATCH_OPERATION','MISMATCH_INSTANCE','MISMATCH_TRANSITION',
      'MISMATCH_VERSION','MISMATCH_SUBMISSION'][keys.indexOf(wrong[0])] : 'MISMATCH_MULTIPLE'
  } catch { return 'UNCLASSIFIED' }
}

// Allow-listed counters only, never proof of coverage or evidence that
// absent effects could be safely retried. Diagnostics cannot reopen a cut.
export function observedPrefix(core) {
  try {
    const {closed,pending,events} = core.observe()
    if (typeof closed !== 'boolean' || !Number.isSafeInteger(pending) || pending < 0 || !Array.isArray(events)) return null
    const send = events.filter(e => e.kind === 'TRANSFER' && e.stage === 'SEND')
    return {closed,pending,
      plans:events.filter(e => e.kind === 'EXECUTION' && e.native.eventType === 'attempt_planned').length,
      prompts:send.filter(e => e.handoff.body.recipient === 'harness').length,
      tools:events.filter(e => e.kind === 'BROKER' && e.stage === 'INVOKE').length,
      toolTransports:send.filter(e => e.native.callId && e.handoff.body.recipient === 'svc').length,
      transitions:send.filter(e => e.native.routeId?.endsWith('/transitions')).length}
  } catch { return null }
}

function transitionProof(source, svc, transport) {
  const id = uuid(source.root[2])
  check(svc.fenced === false && svc.workflowInstanceId === id)
  for (const [expected,ids] of [[3,svc.eventIds],[3,svc.commandIds],[2,svc.submissionIds]]) {
    check(Array.isArray(ids) && ids.length === expected)
    unique(ids,uuid)
  }
  const observed = unique(transport, item => uuid(item.launchId))
  check(svc.calls.length === observed.size)
  unique(svc.calls, item => uuid(item.launchId))
  for (const item of svc.calls) {
    const called = observed.get(item.launchId)
    check(called && String(called.status) === item.statusCode && digest(item.requestDigest) === called.request &&
      digest(item.responseDigest) === called.response)
  }
  const operations = source.events.filter(e => e.kind === 'BROKER')
  check(same(operations.map(e => e.stage),['INVOKE','RETURN','INVOKE','RETURN']))
  const path = 'POST /internal/v1/workflow-instances/'+id+'/transitions'
  const actions = source.events.filter(e => e.native.routeId === path)
  check(same(actions.map(e => e.stage),['SEND','SETTLE','SEND','SETTLE']))
  for (const i of [0,2]) {
    const [send,reply] = actions.slice(i,i+2)
    const {launchId,inputDigest} = send.handoff.body
    const row = observed.get(launchId)
    check(row?.status === 200 && row.request === inputDigest && row.response === reply.objects[0].sha256)
    check(reply.native.statusCode === '200' && same(send.handoff,reply.handoff))
    const {callId,turnExecutionId} = send.native
    check(operations[i+1].native.outcome === 'RECEIVED' && callId && turnExecutionId &&
      [operations[i],operations[i+1],reply].every(e => e.native.callId === callId &&
        e.native.turnExecutionId === turnExecutionId))
    const {objectId,sourceVersion} = reply.objects[0]
    const bytes = source.getObject(objectId,sourceVersion)
    check(hashBytes(bytes) === row.response)
    const answer = JSON.parse(bytes)
    check(answer.workflowInstanceId === id && answer.workflowStateVersion === 2+i/2)
  }
  unique([actions[0],actions[2]], e => uuid(e.handoff.body.launchId))
  unique([actions[0],actions[2]], e => e.native.turnExecutionId)
  return {commands:svc.commandIds,events:svc.eventIds,submissions:svc.submissionIds,calls:svc.calls}
}

export function verifyEffectWindow({source, before, after, transport}) {
  check(source.closed === false && source.pending === 1 && same(source.gaps,['OUTCOME_UNKNOWN']))
  check(!source.events.some(e => e.kind === 'CHECKPOINT'))
  const outstanding = source.obligations.filter(item => item.status === 'UNKNOWN')
  const prompts = source.events.filter(e => e.stage === 'SEND' && e.handoff.body.recipient === 'harness')
  const plans = source.events.filter(e => e.native.eventType === 'attempt_planned')
  check(prompts.length === 2 && plans.length === 2 && outstanding.length === 1 &&
    prompts[1].handoff.body.launchId === outstanding[0].launchId)
  const invocations = source.events.filter(e => e.kind === 'BROKER' && e.stage === 'INVOKE')
  check(invocations.length === 2)
  unique(plans,e => uuid(e.native.nodeVisitId))
  for (const [i,{native:plan}] of plans.entries()) {
    check(plan.generation === '1' && plan.attemptId && prompts[i].native.turnExecutionId === invocations[i].native.turnExecutionId)
    for (const row of [prompts[i],invocations[i]]) {
      check(row.native.attemptId === plan.attemptId && row.native.nodeVisitId === plan.nodeVisitId)
    }
  }
  const first = transitionProof(source,before,transport)
  const second = transitionProof(source,after,transport)
  check(same(first,second) && digest(before.checkpointDigest) === digest(after.checkpointDigest))
  return {checkpointDigest:source.checkpointDigest,svcCheckpointDigest:before.checkpointDigest,
    plans:plans.length,prompts:prompts.length,tools:2,commits:first.events.length,submissions:first.submissions.length,
    calls:first.calls.length,unchanged:true}
}
