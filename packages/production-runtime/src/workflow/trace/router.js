import { randomUUID } from 'node:crypto'
import { createRouteChainExecutor } from '../../../../agent-router/src/route-chain.js'
import { TurnReconciliationStore } from '../../../../agent-router/src/reconciliation/store.js'
import { createIngressDelivery } from '../../../../agent-router/src/ingress-delivery.js'
import { check, hashBytes, encode, same, string } from '../../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { createWorkflowRunDelivery } from '../run-delivery.js'

const log = Object.freeze({ log() {}, warn() {}, error() {} })

/** Router uses an installed, private Harness process behind the existing
 * admission interface. An IPC timeout is ambiguous, never a zero-byte retry. */
export function protectedRouter({ journal, persistenceFile, harness, definition, prepare, enter, leave, witness, onError }) {
  const store = new TurnReconciliationStore({ persistenceFile })
  const handles = new Set()
  const get = id => {
    const agent = harness.agents.find(a => a.agentId === id)
    check(agent && harness.checkBuild() && definition.getAgent(id)?.id === id, 'UNFENCED_ROUTE')
    return agent
  }
  async function deliver(agentId, sessionId, message, opts) {
    const { principalId, cwd } = get(agentId)
    const { callerCorrelation, trafficPlane, messageOrigin } = opts
    const { workflowInstanceId, nodeVisitId, attemptId } = messageOrigin
    check(cwd === opts.cwd && sessionId === 'main' && trafficPlane === 'managed_tx')
    check(workflowInstanceId === journal.root()[2] && callerCorrelation.requestId === attemptId)
    const job = await prepare({ agentId, message, messageOrigin, principalId })
    journal.requireStart()
    const worker = harness.workers.find(x => x.agentId === agentId)
    const processGeneration = Number(worker?.processGeneration)
    check(Number.isSafeInteger(processGeneration) && processGeneration === 1)
    const turnExecutionId = store.mintTurnExecution({ agentId, sessionId, processGeneration, callerCorrelation, trafficPlane })
    const native = { agentId, sessionId, attemptId, nodeVisitId, turnExecutionId, requestId: callerCorrelation.requestId,
      actorPrincipalId: principalId, reconciliationHandle: turnExecutionId, processGeneration: String(processGeneration) }
    const params = { turnExecutionId, sessionId, messageOrigin, cwd, contentBlocks: [{ type: 'text', text: message }] }
    const payload = { agentId, params, transition: job.transition }
    const bytes = encode(payload)
    const promptRequestId = randomUUID()
    store.markAdmitted(turnExecutionId, { promptRequestId, deadlineAtWallMs: Date.now() + 150_000 })
    journal.event({ kind: 'ROUTER', stage: 'ADMIT', native,
      materials: [{ stage: 'ADMIT', bytes: { agentId, sessionId, message, opts, promptRequestId, turnExecutionId } }] })
    const reservation = journal.reserve({ recipient: 'harness', routeId: 'session/prompt', operationId: attemptId,
      actorPrincipalId: principalId, bytes, native })
    store.markPromptWriteAttempted(turnExecutionId)
    enter({ ...job, agentId, sessionId, principalId, turnExecutionId, messageOrigin })
    const { handoff, bytes: reserved } = reservation.start()
    try {
      check(reserved.equals(bytes))
      journal.requireStart()
      const result = await harness.client.prompt({ ...payload, handoff })
      check(result.turnExecutionId === turnExecutionId && agentId === result.agentId && sessionId === result.sessionId &&
        string(result.messageId) && result.trajectoryEpoch === worker.trajectoryEpoch && string(result.reply))
      const proof = { messageId: result.messageId, trajectoryEpoch: result.trajectoryEpoch }
      const response = encode(result)
      reservation.settle({ outcome: 'RECEIVED', proof, response })
      store.markPromptReceipt(turnExecutionId, result)
      store.updateFinalOutput(turnExecutionId, { text: result.reply })
      const settled = store.settleDirect(turnExecutionId, { outcome: 'completed',
        outcomeEvidence: 'exact_turn_end_success', terminationEvidence: 'exact_terminal_then_idle' })
      check(settled.won && harness.checkBuild())
      const query = store.getTurnReconciliation(turnExecutionId)
      const snapshot = query.snapshot
      check(query.state === 'settled' && snapshot.turnExecutionId === turnExecutionId && snapshot.messageId === result.messageId)
      journal.event({ kind: 'ROUTER', stage: 'RESULT', native: { ...native, ...proof, outcome: snapshot.outcome },
        materials: [{ stage: 'RECONCILIATION', bytes: snapshot }] })
      handles.add(turnExecutionId)
      witness.push({ ...proof, turnExecutionId, agentId, request: hashBytes(bytes), response: hashBytes(response) })
      leave(turnExecutionId)
      return { accepted: true, messageId: proof.messageId, turnExecutionId, reconciliationHandle: turnExecutionId }
    } catch (error) {
      onError(error)
      if (reservation.pending()) reservation.unknown()
      throw Object.assign(new Error('outcome unknown'), { envelope: 'outcome_unknown', reconciliationHandle: turnExecutionId })
    }
  }
  const routeChain = createRouteChainExecutor({
    log, ensureRunningForRoute: async (agentId, { plane }) => {
      check(!plane || plane === 'managed_tx')
      get(agentId)
      return { status: 'ready', proc: { pid: harness.pid, deliver: (...args) => deliver(agentId, ...args) } }
    },
  })
  const router = createIngressDelivery({ log, routeChain, reconciliationStore: store,
    workspaceBootstrap: { resolveWorkspace: agentId => get(agentId).cwd },
    resolveAgentById: id => definition.getAgent(id) })
  return {
    deliverRun: createWorkflowRunDelivery({ router, log, config: {}, sessionMode: 'main' }),
    getTurnReconciliation: handle => store.getTurnReconciliation(handle),
    resolveCallerCorrelation: value => store.resolveCallerCorrelation(value),
    inventory() {
      const restored = new TurnReconciliationStore({ persistenceFile })
      check(restored.records.size === handles.size && store.records.size === handles.size)
      return [...handles].map(id => {
        const value = restored.getTurnReconciliation(id)
        check(value.state === 'settled' && value.snapshot.outcome === 'completed')
        // The native durable store intentionally drops the optional output
        // cache. The original is in Harness and the signed handoff receipt.
        const live = store.getTurnReconciliation(id).snapshot
        check(value.snapshot.finalAssistantOutput === null && live.finalAssistantOutput?.truncated === false)
        check(same(JSON.parse(JSON.stringify(value.snapshot)),
          JSON.parse(JSON.stringify({ ...live, finalAssistantOutput: null }))))
        return JSON.parse(JSON.stringify(live))
      })
    },
  }
}
