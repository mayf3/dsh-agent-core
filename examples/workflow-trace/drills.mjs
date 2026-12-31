/** Negative cases run solely on disposable data. No command is reissued
 * after a failed read. Nothing here is installed as a normal read path. */
import { randomUUID } from 'node:crypto'
import { check, hash, same, clone } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { openPageStore } from '../../packages/execution-history/src/workflow-trace-reader/pages.js'
import { openFinal,verifyClosure } from '../../packages/execution-history/src/workflow-trace-reader/closure.js'
import { deliver,documentPage,contentPages } from '../../packages/execution-history/src/workflow-trace-reader/delivery.js'

export async function denied(fn) {
  try { await fn() }
  catch (error) { check(error.code === 'NOT_FOUND_OR_DENIED'); return true }
  check(false,'UNEXPECTED_ALLOW')
}

export async function invalidSelectors(api, id) {
  const cases = [
    { workflowInstanceId:randomUUID() }, { workflowInstanceId:id,view:'SUMMARY' },
    { workflowInstanceId:id,view:'CAUSAL' }, { workflowInstanceId:id,view:'EXPORT' },
    { workflowInstanceId:id,agentId:'other' }, { workflowInstanceId:id,source:'other' },
    { workflowInstanceId:id,cursor:'other' }, { workflowInstanceId:id,authorization:'other' },
  ]
  for (const value of cases) await denied(() => api.read(value))
  return cases.length
}

function refusal(fn) {
  try { fn() } catch (error) {
    check(['DIGEST_MISMATCH','INDEX_LAG','CONFLICT','ATTEMPT_MISMATCH','INTERRUPTED','OUTCOME_UNKNOWN'].includes(error.code))
    return true
  }
  check(false,'UNEXPECTED_ALLOW')
}

/** Keep the signed responses unchanged. Require divergent independent
 * inventories to fail before a coordinating proof can be issued. */
export function compareInventories(cut, expected) {
  const cases = [
    w => { w.svcCheckpoint.census.pop() },
    w => { w.svcCheckpoint.eventIds.pop() },
    w => { w.svcCheckpoint.deliveries.pop() },
    w => { w.local.ledger.lines.pop() },
    w => { w.local.dispatch.reverse() },
    w => { w.local.broker[0].request = hash('wrong-input') },
    w => { w.local.prompts.reverse() },
    w => { w.local.router[0].messageId = w.local.router[1].messageId },
    w => { w.harnessCheckpoint.streams[0].rows.pop() },
    w => { w.harnessCheckpoint.streams[0].objects.pop() },
    w => { w.local.model.shift() },
    w => { w.local.model[0].response = hash('wrong-output') },
  ]
  if (expected.record.model.retryDelayMs) cases.push(
    w => { w.local.prompts.shift() },
    w => { [w.local.prompts[0],w.local.prompts[1]] = [w.local.prompts[1],w.local.prompts[0]] },
    w => { w.local.router[0].turnExecutionId = w.local.router[1].turnExecutionId },
    w => { w.local.prompts[0].trajectoryEpoch = w.local.prompts[2].trajectoryEpoch },
    w => { w.local.ledger.lines.splice(0,5) },
    w => { w.local.model.splice(0,2) },
    w => { w.local.broker[0].turnExecutionId = w.local.prompts[0].turnExecutionId },
  )
  if (expected.record.svc.transportCase) cases.push(
    w => { w.local.broker[0].frames.splice(1,1) },
    w => { w.local.broker[0].frames[2].operationId = w.local.broker[0].frames[0].operationId },
    w => { w.local.broker[0].frames[1].status = '200' },
    w => { const prior = w.local.svc.find(x => x.status === 401)
      prior.response = w.local.svc.find(x => x.status === 200 && x.request === prior.request).response },
    w => { const first = w.svcCheckpoint.calls.find(x => x.statusCode === '401')
      const next = w.svcCheckpoint.calls.find(x => x.statusCode === '200' && x.requestDigest === first.requestDigest)
      ;[first.launchId,next.launchId] = [next.launchId,first.launchId] },
  )
  const {inspect,...rest} = expected
  for (const edit of cases) {
    const value = structuredClone(rest)
    edit(value)
    refusal(() => verifyClosure(cut,{...value,inspect}))
  }
  return cases.length
}

export async function corruption(config, workflowInstanceId, scenario) {
  const grant = await config.access.begin({workflowInstanceId})
  const store = openPageStore(config.scratch,512 * 1024 * 1024)
  try {
    const state = await openFinal(config,grant,store)
    const { manifest,manifestDigest,snapshotId,cut } = state
    const discrepancies = compareInventories(cut,config.witnesses)
    await deliver(state,grant,config,documentPage('manifest',manifest))
    let rejected = false
    let pageCount = 0
    const pages = [...contentPages(state)]
    check(pages.length > 2)
    const first = pages[0]
    await deliver(state,grant,config,first)
    await deliver(state,grant,config,first)
    pageCount++
    if (scenario === 'lost') {
      for (const page of pages.slice(1,-1)) {
        await deliver(state,grant,config,page)
        pageCount++
      }
    }
    try {
      if (scenario === 'lost') {
        await deliver(state,grant,config,documentPage('finished',{manifestDigest,snapshotId,EOF:true}))
      } else {
        check(scenario === 'corrupt')
        const next = clone(first)
        check(next.payload.items.length > 0)
        // A transport fault after source verification. Preserve both original
        // signed range commitments. One changed byte must prevent use.
        const obj = next.payload.items.flatMap(row => row.objects ?? [])
          .flatMap(row => row.chunkMap).find(p => p.data)
        check(obj)
        const bytes = Buffer.from(obj.data,'base64url')
        bytes[0] ^= 1
        obj.data = bytes.toString('base64url')
        check(!same(first.payload,next.payload))
        await deliver(state,grant,config,next)
      }
    } catch {
      rejected = config.receiver.diagnostics.length === 1 &&
        config.receiver.diagnostics[0][0] === 'RECIPIENT_REFUSED' && config.access.blocked()
    }
    check(rejected && !config.audit.counts().VERIFIED,'UNEXPECTED_ALLOW')
    const positions = config.receiver.diagnostics[0]
    if (scenario === 'lost') {
      check(pageCount+1 === pages.length && positions.includes('PENDING_PARTITION'),'UNKNOWN_REJECTION')
    }
    return {positions,discrepancies,duplicateAcceptedOnce:true,rejected,complete:false,deliveredPages:pageCount,
      expectedPages:pages.length,receipt:false,revocation:'UNCONFIRMED'}
  } finally {
    grant.finish()
    store.close()
  }
}
