import { randomUUID } from 'node:crypto'
import { SOURCES, TraceError, check, hash }
  from '../../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { createAccess } from '../../../packages/broker/src/capabilities/workflow/trace-access/authority.js'
import { deliver, documentPage } from '../../../packages/execution-history/src/workflow-trace-reader/delivery.js'

/** Synthetic source responses and a private in-memory exit. The real
 * authority and delivery code control the callback at the point of release.
 * A refusal counts only after all three permits were acquired. */
async function run({deadlines, now, change}) {
  let time = 100_000
  const base = time
  const clock = () => time
  const workflowInstanceId = randomUUID()
  const barrierId = randomUUID()
  const context = {tenantId:'local',environmentId:'lab',agentId:'agt_test',actorPrincipalId:randomUUID(),
    recipient:'receiver',purpose:'workflow-debug',runId:randomUUID(),channelId:randomUUID(),
    view:'FULL',clientId:'reader',sourceClientId:'source',authEpoch:randomUUID()}
  const binding = {context,definitionVersionId:randomUUID(),policyDigest:hash('test'),expiresAt:base+60_000}
  let fresh = true
  let connected = true
  let available = true
  const access = createAccess({binding,clock,acquire:async () => ({issuedAt:base,expiresAt:base+60_000}),
    current:() => fresh && connected,writeAudit:() => true})
  const grant = await access.begin({workflowInstanceId})
  const sources = {}
  let holds = 0
  for (const [i,sourceId] of SOURCES.entries()) {
    const sourceSnapshotId = randomUUID()
    const request = async (action,args) => {
      const body = {args,action,sourceId,barrierId,expiresAt:String(time+5000),
        context:{...grant.scope,releaseId:randomUUID()}}
      const answer = await grant.guard({sourceId,action,request:{body}},async () => {
        check(access.sourcePermitted({body}))
        if (action === 'openInstanceSnapshot') return {body:{result:{candidate:{body:{sourceSnapshotId}}}}}
        if (action === 'hold') {
          holds++
          return {body:{result:{holdId:randomUUID(),expiresAt:String(base+deadlines[i])}}}
        }
        check(action === 'release')
        return {body:{result:{released:true}}}
      })
      return answer.body.result
    }
    await request('openInstanceSnapshot',{workflowInstanceId})
    sources[sourceId] = {request,sourceSnapshotId}
  }
  const state = {snapshotId:hash('frozen'),manifestDigest:hash('document'),
    expiresAt:base+10_000,cut:{sources,clock}}
  let staged = false
  let emitted = false
  const receiver = {
    available:() => available,
    accept({releaseId},deadline,authorize) {
      check(holds === 3 && deadline === base + Math.min(...deadlines))
      staged = true
      time = base + now
      if (change === 'stop') access.quiesce()
      if (change === 'policy') fresh = false
      if (change === 'channel') connected = false
      if (change === 'receiver') available = false
      authorize()
      emitted = true
      return releaseId
    },
    confirm:async id => ({accepted:id}),
  }
  const trust = {assertCurrent:() => check(connected)}
  const config = {receiver,access,trust}
  try {
    await deliver(state,grant,config,documentPage('manifest',{sample:true}),new Set())
    check(emitted && staged)
    return '1'
  } catch (e) {
    if (!(e instanceof TraceError) || !staged || emitted) throw e
    return '0'
  }
}

export async function windows(cases) {
  const results = []
  for (const item of cases) results.push(await run(item))
  return results.join('')
}
