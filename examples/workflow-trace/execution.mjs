/** Run the existing WEC poller, admission ledger and managed Router on a
 * dedicated, newly created instance. No recovery replay on observation loss. */
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { check, encode, hash, same, string, uuid } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { createPrivate } from '../../packages/production-runtime/src/workflow/trace-source/storage.js'
import { createTrust } from '../../packages/broker/src/capabilities/workflow/trace-wire/trust.js'
import { createWorkflowExecutionEngine } from '../../packages/workflow-execution/src/engine.js'
import { attemptIdFor } from '../../packages/workflow-execution/src/attempt-identity.js'
import { protectedRouter } from '../../packages/production-runtime/src/workflow/trace/router.js'
import { protectedLedger } from '../../packages/production-runtime/src/workflow/trace/ledger.js'
import { createAgentBridge } from '../../packages/production-runtime/src/workflow/trace/agent.js'
import { DUE } from './service.mjs'
import { startHarness, instruction } from './harness.mjs'
import { safePosition } from './lab.mjs'
import { validateIdleTurn } from './continuation.mjs'

export async function runWorkflow({ lab, identity, directory, core, service, model, cwd, profile, resolve, progress = () => {} }) {
  const { journal } = core
  const { clients } = identity.state
  const { domainId, definitionVersionId, transitionDefinitionIds } = service.ready
  const ledgerDir = createPrivate(join(lab.dir, 'wec'))
  const { ledger, inventory } = protectedLedger({ journal, dir: ledgerDir,
    commandClientId: agentId => identity.credential(assignee(agentId)).clientId })
  const calls = []
  const turns = []
  const pending = new Map()
  const observed = []
  const { retryDelayMs } = model.build
  const deferred = (id,attemptId) => Boolean(retryDelayMs && id === observed[0]?.nodeVisitId && attemptId === attemptIdFor(id))
  let active
  let trust
  let failure
  const fault = error => {
    progress({ fault: safePosition(error) })
    failure ??= error
  }
  const bridge = createAgentBridge({ journal, identity, service, ledger, current: () => active, trust: () => trust, witness: calls })
  const broker = async input => {
    try { return await bridge(input) } catch (error) { fault(error); throw error }
  }
  const until = journal.requireStart()
  const start = Date.now()
  progress({ stage: 'ORIGIN' })
  const made = await service.create()
  check(made.status === 201 && made.body.workflowStateVersion === 1, 'CREATE_UNCONFIRMED')
  const { workflowInstanceId } = made.body
  const root = journal.root()
  check(uuid(workflowInstanceId) === root[2])
  progress({ stage: 'HARNESS' })
  const harness = await startHarness({ lab, identity, model, core, domainId, cwd, broker, profile })
  let registered = true
  const keys = { core: Object.fromEntries(Object.entries(core.signers).map(([k,s]) => [k,s.publicKey])),
    harness: harness.keys, svc: service.ready.svcKeys, receiver: { RECEIPT: core.receiver.publicKey } }
  trust = createTrust({ ...lab.context, generation: lab.id, keys, notBefore: start, expiresAt: until,
    active: () => registered && harness.available() && service.available() && identity.available() && core.receiver.available() })

  function assignee(agentId) {
    const name = identity.assignees.find(k => clients[k].agentId === agentId)
    check(name)
    return name
  }
  async function detail(agentId) {
    const name = assignee(agentId)
    const response = await service.call(name, '/internal/v1/workflow-instances/' + workflowInstanceId, undefined,
      { native: { agentId } })
    check(response.status === 200, 'DETAIL_DENIED')
    const { detail } = response.body
    check(detail.instance.workflow_instance_id === workflowInstanceId &&
      detail.instance.definition_version_id === definitionVersionId && detail.instance.domain_id === domainId)
    return response.body
  }
  function transitionFor(detail, nodeVisitId) {
    check(!detail.instance.is_terminal && detail.current_node_visit_id === nodeVisitId)
    const options = detail.outgoing_transitions
    const version = detail.instance.workflow_state_version
    const serial = Boolean(service.ready.fixture)
    check(Number.isSafeInteger(version) && version >= 1 && version <= (model.build.tasks ?? identity.assignees.length))
    const choice = profile === 'AuthorReturn' ? [0,1,2,3,5,6][version-1] : version-1
    const selected = transitionDefinitionIds[choice]
    const current = version === 6 ? 0 : version-1
    const allowed = serial ? [transitionDefinitionIds[current],transitionDefinitionIds[6+current],
      ...(version === 5 ? [transitionDefinitionIds[5]] : [])] : [selected]
    check(options.length === allowed.length && allowed.every(id => options.filter(t => t.transition_id === id).length === 1))
    return { workflowInstanceId, transitionDefinitionId: uuid(selected),
      expectedWorkflowStateVersion: version, submissionPayload: choice === 5 ?
        {rootCauseNodeVisitId:uuid(observed[0].nodeVisitId),reasonCode:'NEEDS_REVISION',reason:'synthetic review'} :
        { result: 'ok' } }
  }
  const router = protectedRouter({
    journal, definition: directory.definition, harness, witness: turns,
    persistenceFile: join(ledgerDir, 'reconciliation.json'), onError: fault,
    async prepare({ agentId, message, messageOrigin, principalId }) {
      const { nodeVisitId } = messageOrigin
      const job = pending.get(nodeVisitId)
      check(job?.principalId === principalId && job.agentId === agentId &&
        instruction(job.transition,deferred(nodeVisitId,messageOrigin.attemptId),Boolean(retryDelayMs)) === message)
      const now = await detail(agentId)
      check(same(transitionFor(now.detail, nodeVisitId), job.transition))
      return job
    },
    enter(job) { check(!active); active = job },
    leave(id) { check(id === active.turnExecutionId); active = undefined },
  })
  async function guarded(fn) {
    try { return await fn() } catch (error) { fault(error); throw error }
  }
  const engine = createWorkflowExecutionEngine({
    ledger, ...router, config: { readbackRetryDelayMs: 100, retryDelayMs },
    fetchDuePage: () => guarded(async () => {
      const response = await service.call('scheduler', DUE)
      check(response.status === 200 && response.body.items?.length <= 1)
      const items = []
      for (const { readinessStatus, ...due } of response.body.items) {
        const { nodeVisitId, dispatchIntentId, ownerPrincipalId } = due
        check(readinessStatus === 'READY' && due.workflowInstanceId === workflowInstanceId)
        if (pending.has(nodeVisitId)) {
          const job = pending.get(nodeVisitId)
          check(job.dispatchIntentId === dispatchIntentId && job.principalId === ownerPrincipalId)
          journal.event({ kind: 'DISPATCH', stage: 'OBSERVED', native: {
            nodeVisitId, dispatchIntentId, ownerPrincipalId, eventType: 'REVALIDATED' },
          materials: [{ stage: 'INTENT', bytes: { ...due, readinessStatus } }] })
          items.push(due)
          continue
        }
        const { agentId, record } = await resolve(ownerPrincipalId,'CANDIDATE',{nodeVisitId,dispatchIntentId})
        const name = assignee(agentId)
        check(clients[name].principalId === ownerPrincipalId && agentId === directory.byPrincipal.get(ownerPrincipalId))
        const current = await detail(agentId)
        const transition = transitionFor(current.detail, nodeVisitId)
        const native = { nodeVisitId, dispatchIntentId, ownerPrincipalId, agentId }
        journal.event({ kind: 'DISPATCH', stage: 'OBSERVED', native: {
          ...native, invocationId:record.invocationId, eventType: 'CANDIDATE' },
          materials: [{ stage: 'INTENT', bytes: { ...due, readinessStatus } }, { stage: 'RESOLUTION', bytes: record }] })
        pending.set(nodeVisitId, { name, principalId: ownerPrincipalId, agentId, transition, dispatchIntentId })
        observed.push(native)
        items.push(due)
      }
      return { ok: true, items }
    }),
    resolvePrincipalToAgent: principalId => guarded(async () => {
      const due = observed.at(-1)
      check(due?.ownerPrincipalId === principalId && pending.has(due.nodeVisitId))
      const {nodeVisitId,dispatchIntentId} = due
      const { agentId, record } = await resolve(principalId,'RESOLVED',due)
      check(assignee(agentId) && clients[assignee(agentId)].principalId === principalId)
      journal.event({ kind: 'DISPATCH', stage: 'OBSERVED', native: {
        nodeVisitId, dispatchIntentId, invocationId:record.invocationId, ownerPrincipalId: principalId, agentId, eventType: 'RESOLVED' },
        materials: [{ stage: 'RESOLUTION', bytes: record }] })
      return { ok: true, agentId }
    }),
    readInstanceDetail: ({ agentId, workflowInstanceId: id }) => guarded(async () => {
      check(id === workflowInstanceId)
      return { ok: true, body: await detail(agentId) }
    }),
    buildInstruction: item => {
      const job = pending.get(item.nodeVisitId)
      check(job && item.workflowInstanceId === workflowInstanceId)
      return instruction(job.transition,deferred(item.nodeVisitId,item.attemptId),Boolean(retryDelayMs))
    },
  })
  let continuation
  const deliveries = profile ? Array.from({length:model.build.tasks},(_,i) => harness.agents[i===4 ? 1 : 0]) :
    retryDelayMs ? [harness.agents[0],...harness.agents] : harness.agents
  for (const [n, agent] of deliveries.entries()) {
    progress({ stage: 'POLL', n })
    const poll = await engine.pollOnce()
    if (failure) throw failure
    progress({ stage: 'ADMISSION', actions: poll.admissions?.map(a => a.action), count: turns.length })
    check(poll.admissions?.length === 1 && poll.admissions[0].action === 'admitted' &&
      poll.admissions[0].agentId === agent.agentId && !active && calls.length === (retryDelayMs ? n : n + 1) && turns.length === n + 1,
    'ADMISSION_UNCONFIRMED')
    await engine.reconcileOnce()
    if (failure) throw failure
    const { nodeVisitId } = observed[retryDelayMs && n ? n-1 : n]
    let attempt = ledger.get(nodeVisitId)
    if (retryDelayMs && !n) {
      progress({ stage: 'CONTINUATION' })
      continuation = await validateIdleTurn({ attempt,engine,ledger,service,model,core,turns,calls,retryDelayMs })
      if (failure) throw failure
      continue
    }
    check(attempt.generation === (retryDelayMs && n === 1 ? 2 : 1))
    // Historical-participant visibility can require WEC's own scheduled readback.
    // A closed visit does not assert who completed it. Never reissue a prompt.
    if (attempt.readback?.status === 'pending') {
      const remaining = attempt.readback.nextCheckAtMs - Date.now()
      check(remaining <= 500, 'OUTCOME_UNKNOWN')
      if (remaining >= 0) await delay(remaining + 1)
      await engine.reconcileOnce()
      if (failure) throw failure
      attempt = ledger.get(nodeVisitId)
    }
    progress({ stage: 'RECONCILIATION', phase: attempt.phase, state: attempt.state, judgment: attempt.judgment })
    check(attempt.state === 'SETTLED' && (attempt.phase === 'reconciled' ||
      attempt.readback?.status === 'closed'), 'OUTCOME_UNKNOWN')
  }
  const lastPoll = await engine.pollOnce()
  if (failure) throw failure
  check(!lastPoll.admissions.length && !journal.pending() && !active)
  const final = await detail(deliveries.at(-1).agentId)
  check(final.detail.instance.is_terminal && final.detail.instance.workflow_state_version === (model.build.tasks ?? identity.assignees.length) + 1)
  progress({ stage: 'DRAIN' })
  core.authority.stop()
  const transport = await model.drain()
  await harness.client.drain()
  const harnessCheckpoint = await harness.client.verify()
  const ctl = await service.control('drain')
  const svcCheckpoint = await service.control('verify')
  check(ctl.fenced && svcCheckpoint.fenced)
  const routerRows = router.inventory()
  const local = { ledger: inventory(), broker: calls, prompts: turns, dispatch: observed, svc: service.witness,
    model: transport, router: routerRows }
  const checkpoints = { svc: string(svcCheckpoint.checkpointDigest), harness: string(harnessCheckpoint.checkpointDigest) }
  const proof = journal.fence({ ...checkpoints, ledgerDigest: local.ledger.digest, actor: lab.id })
  const frozen = core.observe()
  check(frozen.closed && proof.checkpointDigest === frozen.checkpointDigest)
  progress({ stage: 'CAPTURED', invocations: transport.length, local: frozen.events.length, rows: local.ledger.lines.length,
    dispatches: local.dispatch.length, calls: local.broker.length, turns: local.prompts.length })
  return { trust, harness, root, keys, local, frozen, harnessCheckpoint, svcCheckpoint, continuation,
    close: () => { registered = false },
    inspect() {
      check(same(inventory(), local.ledger) && harness.checkBuild() && !active)
      return core.observe()
    } }
}
