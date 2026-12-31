import { performance } from 'node:perf_hooks'
import { check, hash, same } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { createReader } from '../../packages/execution-history/src/workflow-trace-reader/index.js'
import { bindWorkflowTrace } from '../../packages/broker/src/capabilities/workflow/trace.js'
import { startIdentity, startDirectory, bindResolver } from './identity.mjs'
import { registerCore, startService } from './service.mjs'
import { startInference } from './inference.mjs'
import { admit, authorize } from './install.mjs'
import { runWorkflow } from './execution.mjs'
import { corruption, denied, invalidSelectors } from './drills.mjs'
import { revoke } from './revocation.mjs'
import { observedPrefix, verifyEffectWindow } from './fault-evidence.mjs'
import { attemptHistory } from './continuation.mjs'
import { transportEvidence } from './transport.mjs'

const elapsed = since => Math.round(performance.now() - since)

async function readTwice(api,workflowInstanceId,run,expected) {
  const version = String(expected+1)
  const before = performance.now()
  const a = await api.read({workflowInstanceId})
  const firstReadMs = elapsed(before)
  const again = performance.now()
  const handle = await api.open({workflowInstanceId})
  const preview = await api.inspect(handle)
  const directoryMs = elapsed(again)
  check(!preview.complete && preview.delivery === 'PENDING' && same(preview,await api.inspect(handle)))
  const b = await api.consume(handle)
  const secondReadMs = elapsed(again)
  await denied(() => api.inspect(handle))
  await denied(() => api.consume(handle))
  check(same(a.coverage,b.coverage) && a.coverage.complete)
  for (const full of [a,b]) {
    const c = full.coverage
    check(full.complete && full.denominatorKnown && full.verifiedThroughCut && full.profile === 'PROTECTED' &&
      full.requestedView === 'FULL' && full.disclosure === 'FULL' && full.finality === 'FINAL' &&
      full.delivery === 'VERIFIED' && c.attribution === 'EXACT' && c.sourceOK && c.viewOK &&
      full.businessOutcome.source === 'svc' && full.businessOutcome.workflowStateVersion === version &&
      full.businessOutcome.eventSequence === version && full.businessOutcome.fact === 'TRANSITIONS_COMMITTED')
    check(Number(c.accounting.partitions) === run.frozen.catalog.producers.length +
      run.harnessCheckpoint.streams.length + run.svcCheckpoint.census.length)
    check(Number(c.accounting.obligations) === Number(c.handoffs) + run.svcCheckpoint.calls.length)
  }
  const first = run.trust.verify('receiver','RECEIPT',a.finished)
  const second = run.trust.verify('receiver','RECEIPT',b.finished)
  check(preview.snapshotId === second.snapshotId && first.EOF && second.EOF)
  for (const field of ['receiptId','snapshotId','manifestDigest','deliveryId']) check(first[field] !== second[field])
  return {coverage:a.coverage,firstReadMs,secondReadMs,directoryMs,previewComplete:false,receipts:[hash(a.finished),hash(b.finished)],
    distinctDeliveries:true,sameContent:true,staleHandleDenied:true}
}

export async function joint(lab,opts,step,observeFailure = () => {}) {
  const { dirs,scenario,model:input,svcDigest,runtimeDigest } = opts
  step('identity')
  const five = scenario.startsWith('podcast-five')
  const profile = scenario.startsWith('author-return') ? 'AuthorReturn' :
    scenario.startsWith('author-review') ? 'AuthorReview' : undefined
  const tasks = input.tasks ?? 2
  const identity = await startIdentity(lab,dirs.auth,five)
  const directory = await startDirectory(lab,identity)
  const core = registerCore(lab,identity)
  const resolver = bindResolver(identity,directory,core.journal)
  step('service')
  const transportCase = scenario.includes('transport') ? 'FirstTransition' : undefined
  const service = await startService({lab,identity,directory,core,cwd:dirs.svc,count:identity.assignees.length,profile,transportCase,onBootFailure:observeFailure})
  check(service.build === svcDigest)
  step('inference')
  let before
  const beforeExhaustion = scenario === 'after-commit' ? async () => {
    check(!before)
    before = await service.control('verify')
  } : undefined
  const model = await startInference({lab,...input,beforeExhaustion})
  check(model.build.runtimeDigest === runtimeDigest)
  const bundle = {lab,identity,directory,core,service,model,cwd:dirs.harness,profile}
  const registration = await admit(bundle)
  step('execution')
  const progress = event => {
    if (['ORIGIN','HARNESS','POLL','ADMISSION','RECONCILIATION','CONTINUATION','DRAIN','CAPTURED'].includes(event.stage)) {
      step('execution-'+event.stage+(Number.isInteger(event.n) ? '-'+event.n : ''))
    }
  }
  const args = {...bundle,resolve:resolver.resolve,progress}
  let run
  try {
    if (input.exhaust) return await exhausted(args,scenario,() => before)
    run = await runWorkflow(args)
  } catch (error) {
    core.authority.stop()
    observeFailure({...model.diagnostics(),observedPrefix:observedPrefix(core)})
    throw error
  }
  const workflowInstanceId = run.root[2]
  check(run.svcCheckpoint.eventIds.length === tasks + 1 && run.svcCheckpoint.submissionIds.length === tasks &&
    run.harness.agents.length === identity.assignees.length && run.local.broker.length === tasks)
  const {local,svcCheckpoint,harnessCheckpoint} = run
  const witness = {
    workflowDigest:hash(workflowInstanceId),checkpointDigests:[svcCheckpoint.checkpointDigest,
      run.frozen.checkpointDigest,harnessCheckpoint.checkpointDigest],
    calls:svcCheckpoint.calls.length,outboxDeliveries:svcCheckpoint.deliveries.length,
    dispatches:local.dispatch.length,walEntries:local.ledger.lines.length,walDigest:local.ledger.digest,
    sessionRows:harnessCheckpoint.streams.map(s => s.rows.length+1),
    modelStatus:local.model.map(m => m.status),modelDigest:hash(local.model),brokerDigest:hash(local.broker),
    commits:svcCheckpoint.eventIds.length,submissions:svcCheckpoint.submissionIds.length,
    participants:run.harness.agents.length,tools:local.broker.length,
    ...(transportCase ? {transport:transportEvidence(run)} : {}),
    ...(run.continuation ? {continuation:run.continuation,turns:local.prompts.length,attemptHistory:attemptHistory(run)} : {}),
  }
  const expectedStatus = input.retryDelayMs ? ['503','200','503','200','200','200','200'] : local.prompts.flatMap((_,i) => [1,2].flatMap(step =>
    input.failures.includes(2*i+step) ? ['503','200'] : ['200']))
  check(same(witness.modelStatus,expectedStatus))
  const pinned = {authContractDigest:identity.runtimeDigest,svcDigest,modelRuntime:runtimeDigest,
    weights:input.weightsDigest,harnessBuild:run.harness.buildDigest,policyVersion:run.frozen.catalog.policyVersion}
  let reader
  let atStop = 0
  let triggers = 0
  const config = authorize({...bundle,registration,run,resolver,onStep:({sourceId,action}) => {
    step(sourceId + '-' + action)
    if (scenario === 'cutoff' && action === 'hold' && sourceId === 'svc' && ++triggers === 4) {
      atStop = config.audit.counts().RECEIVER_DELIVERED
      reader.stop()
    }
  }})
  await config.receiver.install({...config,keys:run.keys})
  reader = createReader(config)
  lab.add(() => reader.stop())
  const api = bindWorkflowTrace({ reader,verifyCaller:registration.current })
  const refusedSelectors = await invalidSelectors(api,workflowInstanceId)
  let result
  if (input.retryDelayMs) {
    check(run.continuation && local.prompts.length === 3 && witness.tools === 2 && witness.submissions === 2 &&
      local.prompts[0].trajectoryEpoch === local.prompts[1].trajectoryEpoch &&
      new Set(local.prompts.map(p => p.turnExecutionId)).size === 3 &&
      new Set(local.prompts.map(p => p.messageId)).size === 3)
  }
  if (['source-exit','receiver-exit'].includes(scenario)) {
    const handle = await api.open({workflowInstanceId})
    check((await api.inspect(handle)).delivery === 'PENDING')
    const target = scenario === 'source-exit' ? run.harness : config.receiver
    await target.close()
    check(!target.alive() && !target.available())
    const status = await api.consume(handle).catch(error => error.code)
    check(['NOT_FOUND_OR_DENIED','INTERRUPTED'].includes(status))
    reader.stop()
    await denied(() => api.consume(handle))
    await denied(() => api.read({workflowInstanceId}))
    const counts = config.audit.counts()
    check(counts.RECEIVER_DELIVERED === 1 && counts.RECEIVER_COMMITTED === 1 && !counts.VERIFIED)
    result = {status,complete:false,previewOnly:true,receipt:false,revocation:'UNCONFIRMED'}
  } else if (scenario === 'corrupt' || scenario.endsWith('lost')) {
    result = await corruption(config,workflowInstanceId,scenario === 'corrupt' ? 'corrupt' : 'lost')
  } else {
    if (scenario === 'cutoff') {
      const status = await api.read({workflowInstanceId}).catch(error => error.code)
      check(status === 'INTERRUPTED' && atStop === 3 && !config.audit.counts().VERIFIED)
      result = { complete:false,status,atStop,receipt:false }
    } else {
      try {
        result = await readTwice(api,workflowInstanceId,run,tasks)
      } catch (e) {
        observeFailure({positions:config.receiver.diagnostics,verified:config.audit.counts().VERIFIED ?? 0})
        throw e
      }
      if (five || profile) {
        const checks = config.receiver.checks()
        check(checks.length === 2 && same(checks[0],checks[1]) && /^[0-9a-f]{64}$/.test(checks[0].digest))
        result.inspection = checks[0]
      }
      result.submissionCounts = config.receiver.submissionCounts()
      check(same(result.submissionCounts, [String(witness.submissions),String(witness.submissions)]))
      const {coverage} = result
      check(Number(coverage.modelRequests) === local.model.length && Number(coverage.toolCalls) === witness.tools &&
        Number(coverage.workflowAttempts) === local.prompts.length && Number(coverage.toolTransports) === (2 * tasks + (transportCase ? 1 : 0)) &&
        Number(coverage.sessions) === witness.participants && Number(coverage.sessionRows) === witness.sessionRows.reduce((a,b)=>a+b))
    }
    step('revoke')
    result.revocation = await revoke({ identity,service,run,reader,config })
    result.rejectedAfterRevocation = await denied(() => api.read({workflowInstanceId}))
    check(!config.receiver.diagnostics.length && config.audit.counts().HELD === config.audit.counts().RELEASED)
    if (scenario === 'cutoff') check(atStop === config.audit.counts().RECEIVER_DELIVERED && config.audit.counts().RELEASED_ABORTED === 1)
  }
  check(service.witness.length === witness.calls && hash(local.broker) === witness.brokerDigest && !service.diagnostics.length)
  config.corePort.stop()
  const auditProof = config.audit.verify(result.receipts ?? [],config.record.reader)
  return { profile:profile ? 'WTI/1 isolated '+profile : five ? 'WTI/1 isolated SerialFive' : 'WTI/1 isolated two-agent',scenario,pinned,witness,refusedSelectors,result,audit:config.audit.counts(),auditProof }
}

async function exhausted(args,scenario,prior) {
  const {core,identity,service,model} = args
  let rejected = false
  try { await runWorkflow(args) } catch { rejected = true }
  core.authority.stop()
  const {calls,busy,failed} = model.observe()
  const late = scenario === 'after-commit'
  const modelStatus = calls.map(c=>c.status)
  check(rejected && !busy && !failed && same(modelStatus,late ? ['200','200','200','503','503'] : ['503','503']))
  check(calls.at(-2).request === calls.at(-1).request && calls.at(-2).response === calls.at(-1).response)
  const source = core.observe()
  const witness = late
    ? verifyEffectWindow({source,before:prior(),after:await service.control('verify'),transport:service.witness})
    : firstStep(source)
  check(core.observe().checkpointDigest === source.checkpointDigest && same(calls,model.observe().calls) &&
    !service.diagnostics.length && core.journal.pending() === source.pending)
  return { profile:'WTI/1 isolated two-agent',scenario,
    pinned:{authContractDigest:identity.runtimeDigest,svcDigest:service.build,modelRuntime:model.build.runtimeDigest,
      weights:model.build.weightsDigest},
    witness:{workflowDigest:hash(source.root[2]),modelStatus,modelDigest:hash(calls),...witness},
    result:{complete:false,receipt:false,status:'OUTCOME_UNKNOWN',pending:source.pending,revocation:'UNCONFIRMED'} }
}

function firstStep(source) {
  const launches = source.obligations.filter(o=>o.status === 'UNKNOWN')
  check(!source.closed && source.pending === 1 && launches.length === 1 && source.gaps.includes('OUTCOME_UNKNOWN'))
  const prompts = source.events.filter(e=>e.stage === 'SEND' && e.handoff.body.recipient === 'harness')
  check(prompts.length === 1 && prompts[0].handoff.body.launchId === launches[0].launchId)
  check(!source.events.some(e=>e.kind === 'BROKER' || e.kind === 'CHECKPOINT' ||
    e.native.routeId?.endsWith('/transitions')))
  check(source.events.filter(e=>e.native.eventType === 'attempt_planned').length === 1)
  return {checkpointDigest:source.checkpointDigest,plans:1,prompts:1,tools:0}
}
