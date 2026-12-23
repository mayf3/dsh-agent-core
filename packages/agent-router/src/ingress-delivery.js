/**
 * @agent-core/agent-router/src/ingress-delivery.js — ingress message
 * delivery and the AGENT ROUTER DELIVERY V0 admission seam (extracted from
 * src/index.js in the PR #42 structure refactor — no semantic change).
 *
 * `onIngress` delivers one channel ingress through the channel model:
 *   ChannelConversation -> Binding -> Agent + Session -> reply.
 * `deliver` is the frozen admission interface:
 *   deliver({ requestId, agentId, sessionMode: 'main'|'fresh', message })
 *     -> { accepted: true, sessionId, messageId }
 * Both paths run the CLAUSE-PROC-BOUNDED rule 8 reconciliation-capacity
 * precheck BEFORE any spawn/write.
 */
import { createHash } from 'node:crypto'
import { ingressBindingNamespace, feishuReplyOwed } from './channel-conversation.js'
import { classifyFailureStage, isRecoveryFenceResult, isOutcomeUnknown, notifyOutcomeUnknown } from './process/ingress-failure.js'
import { createRecoveryAdmission } from './reconciliation/admission.js'
import { outerFailureProjection } from './reconciliation/query.js'
import { authenticatedFeishuFields, ingressTurnOpts, authenticatedCorrelation } from './ingress-authenticated.js'
import { createLateReplyDelivery } from './conversation/late-reply.js'
/**
 * Create the ingress/delivery surface bound to one router mount.
 * @param {object} deps
 * @param {object} deps.log - structured logger.
 * @param {object|undefined} deps.feishu - the Feishu channel service (when
 *   present; reply transport for Feishu-entry ingresses).
 * @param {object} deps.workspaceBootstrap - workspace-bootstrap service.
 * @param {object} deps.store - BindingStore (fresh-session mapping table).
 * @param {object} deps.reconciliationStore - the Router reconciliation store.
 * @param {object} deps.routeChain - the unified route-attempt chain executor
 *   (AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_IMPL_V1 CTR-IMPL-002): both entries
 *   below call the SAME seam — no entry-local chain logic exists.
 * @param {function} deps.resolveAgentRef - Agent Definition ref resolver.
 * @param {function} deps.resolveChannelConversation - first-contact resolve.
 * @param {function} deps.resolveEffectiveWorkspace - Binding workspace rule.
 */
export function createIngressDelivery({
  log, feishu, workspaceBootstrap, store, reconciliationStore,
  routeChain, resolveAgentRef, resolveAgentById, resolveChannelConversation, resolveEffectiveWorkspace,
  registerAuthenticatedIngress,
  resolveCallerWaitMs,
  // WPB R2-A port（B3）：未绑定/无凭据 ingress 失败的恢复观察信号（evidence-only）。
  reportRecoveryIngressFailure,
  maybeRolloverStaleMain,
  admitDelivery,

}) {
  const deliveries = []
  function noteUnboundFailure(authenticatedFeishu) {
    if (!authenticatedFeishu) return
    try {
      reportRecoveryIngressFailure?.()
    } catch {
      // Observe-only evidence cannot rewrite the legacy ingress result.
    }
  }
  const lateReplies = createLateReplyDelivery({ reconciliationStore, routeChain, feishu, log })
  const recoveryAdmission = createRecoveryAdmission(reconciliationStore, routeChain)
  /**
   * Deliver one ingress message through the channel model:
   *   ChannelConversation -> Binding -> Agent + Session -> reply.
   * The Feishu Connector stays stateless: it only forwards the ingress; the
   * router resolves the binding and dispatches (D-002: the connector does not
   * persist Agent / Session state). Any future entry (Mobile/Web Product
   * Gateway) delivers through this same path.
   *
   * FROZEN NAMESPACE SEMANTICS (merge audit FIX 1): the Feishu connector
   * classifies ingress.channel as the MESSAGE SUBTYPE ('p2p' | 'group' |
   * 'thread') — transport detail, never a Binding namespace. The Binding
   * namespace for every Feishu ingress is 'feishu' (`feishu:<conversationId>`
   * durable Bindings keep matching; nothing is migrated or orphaned), and
   * only the mobile Product API entry uses its own namespace ('mobile',
   * `mobile:<surfaceId>`). Reply is owed exactly for the Feishu entry.
   * @param {object} ingress - { channel?, chatId, conversationId, sender,
   *   text }; channel absent => Feishu entry (legacy callers).
   * @returns {Promise<{reply:string, agentId:string, sessionId:string,
   *   pid?:number} | {error:Error, failureStage:'admission'|'execution'} |
   *   {error:Error, failureStage:'reply_delivery', executionResult:object,
   *   replyDelivery:'failed'|'unknown', partialDelivery:'possible',
   *   confirmedChunkReceipts:'unavailable', failureReceipt:object}>} result.
   */
  async function deliverIngress(ingress, authenticatedFeishu) {
    const namespace = ingressBindingNamespace(ingress)
    const evSummary = `channel=${ingress.channel ?? '(none)'} chat=${ingress.chatId} sender=${ingress.sender?.openId?.slice(0, 6)} text="${(ingress.text ?? '').slice(0, 60)}"`
    const isFeishuEntry = feishuReplyOwed(ingress)
    let channelConversation
    let binding
    let turnStarted = false
    let lateReplyTarget = null
    try {
      const trusted = authenticatedFeishu ? authenticatedFeishuFields(ingress) : null
      reconciliationStore.tryRecoverDurableWrite?.()
      recoveryAdmission.assertReady()
      ;({ channelConversation, binding } = await resolveChannelConversation({
        channel: namespace,
        externalId: ingress.conversationId,
        // The product entry's already-decided initial binding triple values
        // (opaque data here — the Router never derives workspace or session
        // values from channel identities).
        workspace: ingress.workspace,
        sessionId: ingress.session,
      }))
      // Interactive chat non-interference: background managed_tx fences never
      // block human interactive chat.
      recoveryAdmission.assertUnfenced(binding.activeAgentId, { plane: 'interactive_chat' })
      log.log(`channelConversation ${channelConversation.id.slice(0, 24)}... -> binding -> agent ${binding.activeAgentId} + session ${binding.activeSessionId} (${evSummary})`)
      // AGENT_CORE_BINDING_WORKSPACE_V1: resolve the Binding's effective
      // workspace and hand it to the turn as the SESSION cwd (R1 create /
      // R2 resume-compare / R3 mismatch reject — all enforced in the
      // demo-server session seam). A valid-but-missing workspace directory is
      // the normal bootstrap path (idempotent ensure, never a rejection).
      const { workspaceId, workspacePath } = resolveEffectiveWorkspace(binding)
      if (workspaceId !== null) {
        await workspaceBootstrap.ensureWorkspace(workspaceId)
      }
      // MAIN_SESSION_RESET_V1 §3.1: entry-agnostic lazy daily rollover before logical-main turn.
      if (binding.activeSessionId === 'main' && typeof maybeRolloverStaleMain === 'function') {
        await maybeRolloverStaleMain(binding.activeAgentId)
      }
      // CLAUSE-PROC-BOUNDED rule 8: capacity precheck before spawn/write.
      reconciliationStore.assertMintCapacity(binding.activeAgentId)
      // Unified route-attempt seam (CTR-IMPL-002): the ordered route chain,
      // per-attempt journal and STOP_CHAIN policy all live in the executor —
      // this entry owns only the channel/binding resolution around it.
      const opts = { ...ingressTurnOpts(ingress, namespace, channelConversation.id, workspacePath, isFeishuEntry), trafficPlane: 'interactive_chat' }
      if (trusted !== null) {
        if (typeof registerAuthenticatedIngress !== 'function') {
          throw new TypeError('authenticated Feishu ingress registrar unavailable')
        }
        registerAuthenticatedIngress(opts, authenticatedCorrelation(trusted, channelConversation.id))
      }
      turnStarted = true
      if (isFeishuEntry) lateReplyTarget = lateReplies.capture(ingress)
      const turnResult = await routeChain.runTurnWithRouteChain(binding.activeAgentId, {
        sessionId: binding.activeSessionId,
        deadlineMs: resolveCallerWaitMs?.(binding.activeAgentId, authenticatedFeishu ? 'feishu' : namespace),
        message: ingress.text ?? '',
        opts,
      })
      // C-010: UNKNOWN keeps reconciliation and surfaces through CTR-W3.
      // Legacy process-factory fakes returning a bare {reply} keep working.
      if (turnResult?.status === 'outcome_unknown') {
        throw Object.assign(
          new Error(`turn outcome unknown (agent ${binding.activeAgentId}, deadline ${turnResult.deadlineAtWallMs ?? 'n/a'}); reconciliation handle ${turnResult.reconciliationHandle}`),
          {
            code: 'AGENT_PROCESS_TURN_OUTCOME_UNKNOWN',
            status: 'outcome_unknown',
            envelope: 'outcome_unknown',
            reconciliationHandle: turnResult.reconciliationHandle,
            deadlineAtWallMs: turnResult.deadlineAtWallMs,
            evidence: turnResult.evidence,
          },
        )
      }
      const reply = turnResult?.reply ?? ''
      log.log(`agent ${binding.activeAgentId} (pid ${turnResult.pid}) produced a ${Buffer.byteLength(reply, 'utf8')}B reply`)
      const executionResult = {
        reply,
        agentId: binding.activeAgentId,
        sessionId: binding.activeSessionId,
        pid: turnResult.pid,
        ...(turnResult?.status === undefined ? {} : { status: turnResult.status }),
        ...(turnResult?.reconciliationHandle === undefined ? {} : { reconciliationHandle: turnResult.reconciliationHandle }),
        ...(turnResult?.evidence === undefined ? {} : { evidence: turnResult.evidence }),
      }
      // Feishu reply is the FEISHU entry's transport half; non-feishu
      // surfaces (mobile Product API) return the reply to their own caller.
      if (feishu !== undefined && isFeishuEntry) {
        try {
          // Reply to the originating message (in-thread automatically when
          // the ingress is a topic thread).
          await feishu.reply(feishu.replyTargetFor(ingress).replyTo(ingress.messageId), reply, { ux: { rendering: 'markdown', autoMentionTriggerSender: true } })
          log.log(`reply sent back to ${ingress.conversationId.slice(0, 12)}...`)
        } catch (error) {
          noteUnboundFailure(authenticatedFeishu)
          const deterministicCodes = new Set(['permission_denied', 'format_error', 'target_revoked', 'rate_limited'])
          const replyDelivery = deterministicCodes.has(error?.code) ? 'failed' : 'unknown'
          const receiptText = replyDelivery === 'unknown'
            ? '[agent-core] 答案已生成，但投递结果未知，可能已送达；可能部分送达，已确认块回执不可用。'
            : '[agent-core] 答案已生成，但回复投递失败；可能部分送达，已确认块回执不可用。'
          let failureReceipt = { status: 'not_attempted' }
          try {
            await feishu.reply(feishu.replyTargetFor(ingress).replyTo(ingress.messageId), receiptText)
            failureReceipt = { status: 'delivered' }
          } catch {
            failureReceipt = { status: 'failed' }
          }
          log.error(`reply delivery failed for ${binding.activeAgentId}: ${error?.code ?? 'unclassified'}`)
          if (error?.canaryNonce !== undefined) routeChain.noteCanaryExternalDelivery?.(error.canaryNonce)
          return {
            error,
            failureStage: 'reply_delivery',
            executionResult,
            replyDelivery,
            partialDelivery: 'possible',
            confirmedChunkReceipts: 'unavailable',
            failureReceipt,
          }
        }
      }
      // CTR-I2-015 observer external-delivery lifecycle point (structural
      // nonce only — never prompt/sender content).
      if (turnResult?.canaryNonce !== undefined) {
        routeChain.noteCanaryExternalDelivery?.(turnResult.canaryNonce)
      }
      return executionResult
    } catch (error) {
      noteUnboundFailure(authenticatedFeishu)
      if (isFeishuEntry && turnStarted && !error?.fencedBy && isOutcomeUnknown(error)) {
        lateReplies.watch(error, { agentId: binding?.activeAgentId, sessionId: binding?.activeSessionId, target: lateReplyTarget })
      }
      const failureStage = classifyFailureStage(error, turnStarted)
      log.error(`delivery to ${binding?.activeAgentId ?? 'unresolved'} failed during ${failureStage}: ${error?.code ?? 'unclassified'}`)
      if (feishu !== undefined && isFeishuEntry) {
        try {
          if (!await notifyOutcomeUnknown({ error, feishu, ingress, target: lateReplyTarget, lateReplies })) {
            await feishu.reply(feishu.replyTargetFor(ingress).replyTo(ingress.messageId), `[agent-core] delivery failed: ${error?.deliveryFailure?.userMessage ?? error?.message ?? error}`)
          }
        } catch { /* best effort */ }
        // CTR-I2-015 observer external-delivery lifecycle point (failure
        // receipt path — CANARY-C expects exactly one failure delivery).
        if (error?.canaryNonce !== undefined) routeChain.noteCanaryExternalDelivery?.(error.canaryNonce)
      }
      if (isRecoveryFenceResult(error)) {
        const recoveryHandle = error?.fencedBy ?? error?.reconciliationHandle
        const recovery = typeof recoveryHandle === 'string'
          ? reconciliationStore.recoveryDiagnostic?.(recoveryHandle, {
              failureStage,
              requestAdmission: failureStage === 'admission' ? 'not_admitted' : 'accepted',
            }) ?? {}
          : {}
        return outerFailureProjection(error, failureStage, recovery)
      }
      return { error, failureStage }
    }
  }

  // Public Router route and private SDK/PolicyGate callback share delivery
  // mechanics but never share the authority to register provenance.
  const onIngress = (ingress) => deliverIngress(ingress, false)
  const onAuthenticatedFeishuIngress = (ingress) => deliverIngress(ingress, true)

  /**
   * AGENT_CORE_AGENT_SESSION_MESSAGING_V1 R4 — exact-allowlist validation of
   * the optional trusted message-source sidecar. The sidecar is a
   * control-plane argument (never model input): every field is allowlisted,
   * the object is frozen (detach) before it travels, malformed metadata is
   * rejected fail-loud, and unknown control fields never forward. Callers
   * that omit the sidecar keep the historical `source:{kind:'user'}`.
   *
   * WORKFLOW_AGENT_EXECUTION_V1 adds exactly ONE second trusted shape — the
   * runtime-owned workflow execution provenance produced by the workflow-
   * execution engine (workflowInstanceId/nodeVisitId/attemptId are UUIDs /
   * ledger-minted ids, never caller claims). Any other kind stays rejected.
   */
  function validateMessageOrigin(controlOpts) {
    if (controlOpts === undefined || controlOpts === null) return undefined
    if (typeof controlOpts !== 'object' || Array.isArray(controlOpts)) {
      throw new TypeError('agent-router: deliver control options must be an object')
    }
    for (const key of Object.keys(controlOpts)) {
      if (key !== 'messageOrigin') {
        throw new TypeError(`agent-router: deliver control option "${key}" is not allowlisted`)
      }
    }
    const origin = controlOpts.messageOrigin
    if (origin === undefined) return undefined
    if (origin === null || typeof origin !== 'object' || Array.isArray(origin)) {
      throw new TypeError('agent-router: messageOrigin must be an object')
    }
    if (origin.kind === 'workflow_execution') {
      const keys = Object.keys(origin)
      if (keys.length !== 4
        || !keys.includes('workflowInstanceId') || !keys.includes('nodeVisitId') || !keys.includes('attemptId')) {
        throw new TypeError('agent-router: workflow_execution messageOrigin must be exactly { kind, workflowInstanceId, nodeVisitId, attemptId }')
      }
      for (const field of ['workflowInstanceId', 'nodeVisitId']) {
        if (typeof origin[field] !== 'string' || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(origin[field])) {
          throw new TypeError(`agent-router: messageOrigin.${field} must be a UUID string`)
        }
      }
      if (typeof origin.attemptId !== 'string' || !/^wfeat-[0-9a-f]{24}$/.test(origin.attemptId)) {
        throw new TypeError('agent-router: messageOrigin.attemptId must be a wfeat-* ledger attempt id')
      }
      return Object.freeze({
        kind: 'workflow_execution',
        workflowInstanceId: origin.workflowInstanceId,
        nodeVisitId: origin.nodeVisitId,
        attemptId: origin.attemptId,
      })
    }
    const originKeys = Object.keys(origin)
    if (originKeys.length !== 3
      || !originKeys.includes('kind') || !originKeys.includes('sourceAgentId') || !originKeys.includes('correlation')) {
      throw new TypeError('agent-router: messageOrigin must be exactly { kind, sourceAgentId, correlation }')
    }
    if (origin.kind !== 'inter_agent') {
      throw new TypeError('agent-router: messageOrigin.kind must be "inter_agent" or "workflow_execution"')
    }
    if (typeof origin.sourceAgentId !== 'string' || !/^agt_[A-Za-z0-9_-]+$/.test(origin.sourceAgentId)) {
      throw new TypeError('agent-router: messageOrigin.sourceAgentId must be an exact agt_* id')
    }
    if (typeof origin.correlation !== 'string' || origin.correlation === '') {
      throw new TypeError('agent-router: messageOrigin.correlation must be a non-empty opaque string')
    }
    return Object.freeze({ kind: origin.kind, sourceAgentId: origin.sourceAgentId, correlation: origin.correlation })
  }

  /**
   * AGENT ROUTER DELIVERY V0 — the frozen admission interface:
   *
   *   deliver({ requestId, agentId, sessionMode: 'main'|'fresh', message })
   *     -> { accepted: true, sessionId, messageId }
   *
   * AGENT_CORE_AGENT_SESSION_MESSAGING_V1 R4 adds ONE optional trusted
   * control-plane argument: `deliver(req, { messageOrigin })` — the generic
   * parent-owned source sidecar (exact-allowlisted, frozen, malformed
   * input rejected) that rides the admission opts into the process prompt
   * path. Session selection remains Router-owned and untouched.
   * `accepted: true` means ONLY "the message entered the correct DSH
   * Session's inbox" — it NEVER waits for the agent turn / model round to
   * finish (the turn continues asynchronously). The admission seam is:
   *
   *   ensureRunning(agentId)           find-or-start the agent's DSH process
   *   -> session resolution            'main' fixed; fresh mapped by requestId
   *   -> proc.deliver(sessionId, text) session/prompt receipt = inbox accept
   *   -> { accepted, sessionId }       return immediately
   *
   * Session selection is the ROUTER's policy and takes NO caller input:
   *
   * - `main`: sessionId is ALWAYS the fixed `main` (exists -> the per-agent
   *   demo-server resumes the persisted session; absent -> creates). This is
   *   the only Session V0 allows to continue across jobs.
   * - `fresh`: the FIRST delivery of a requestId mints a brand-new native
   *   session id (`fresh-<sha256(agentId\0requestId)>`); every retry of the
   *   SAME requestId returns the SAME mapping (durably persisted, survives
   *   control-plane restarts); a DIFFERENT requestId mints a DIFFERENT
   *   session. The caller never addresses a session — the frozen interface
   *   has no sessionId field, and a stray one is rejected fail-loud, so no
   *   caller can specify or resume an arbitrary historical non-main session.
   *
   * The Router does NOT understand Workflow / Forum / Team / Mailbox /
   * notification retry queues / scheduler coupling: this is a pure
   * (agentId, session) admission entry.
   *
   * @param {object} req - { requestId, agentId, sessionMode, message }.
   * @returns {Promise<{accepted:true, sessionId:string}>}
   */
  async function deliver(req, controlOpts = undefined) {
    recoveryAdmission.assertReady()
    const requestId = req?.requestId
    const sessionMode = req?.sessionMode
    const message = req?.message
    // R4: trusted sidecar validated + frozen BEFORE any admission work.
    const messageOrigin = validateMessageOrigin(controlOpts)
    if (typeof requestId !== 'string' || requestId === '') {
      throw new TypeError('agent-router: deliver requestId must be a non-empty string')
    }
    if (sessionMode !== 'main' && sessionMode !== 'fresh') {
      throw new TypeError(`agent-router: deliver sessionMode must be 'main' or 'fresh' (got ${JSON.stringify(sessionMode)})`)
    }
    if (typeof message !== 'string') {
      throw new TypeError('agent-router: deliver message must be a string')
    }
    if (req?.sessionId !== undefined) {
      // DELIVERY V0 boundary: the frozen interface has no sessionId. Reject
      // fail-loud (the same policy product-api applies to switchAgent) so no
      // caller can name or resume an arbitrary historical non-main session.
      throw new TypeError('agent-router: deliver has no sessionId field — the Router owns session selection (main | fresh-by-requestId)')
    }
    const agentRef = req?.agentId
    if (typeof agentRef !== 'string' || agentRef.trim() === '') {
      throw new TypeError('agent-router: deliver agentId must be a non-empty string')
    }
    let agent
    if (messageOrigin?.kind === 'inter_agent' || messageOrigin?.kind === 'workflow_execution') {
      // AGENT_CORE_EXACT_PRINCIPAL_AGENT_RESOLUTION_V1 CTR-EPAR-005: A2A and
      // WORKFLOW_AGENT_EXECUTION_V1 message-origin admission resolve the
      // target by EXACT Agent Definition id only — the display-name fallback
      // of resolveAgentRef must never pick a different Agent whose name
      // matches a previously valid id (TOCTOU wrong-target family). Missing
      // -> AGENT_NOT_FOUND, disabled -> AGENT_DISABLED, both before any
      // prompt byte (the codes are the existing §5 delivery taxonomy the ASM
      // provider maps). One synchronous exact lookup: no await between read
      // and enabled check.
      try {
        agent = resolveAgentById(agentRef)
      } catch {
        throw Object.assign(new Error(`agent-router: agent not found: ${agentRef}`), {
          code: 'AGENT_NOT_FOUND',
          proven: 'zero_byte',
        })
      }
      if (agent?.disabled === true) {
        throw Object.assign(new Error(`agent-router: target Agent is disabled: ${agentRef}`), {
          code: 'AGENT_DISABLED',
          proven: 'zero_byte',
        })
      }
      if (agent?.id !== agentRef) {
        throw Object.assign(new Error(`agent-router: agent not found: ${agentRef}`), {
          code: 'AGENT_NOT_FOUND',
          proven: 'zero_byte',
        })
      }
    } else {
      try {
        agent = resolveAgentRef(agentRef)
      } catch (error) {
        if (messageOrigin !== undefined
          && error?.code === 'AGENT_NOT_FOUND'
          && typeof resolveAgentById === 'function') {
          try {
            const defined = resolveAgentById(agentRef)
            if (defined?.disabled === true) {
              throw Object.assign(new Error(`agent-router: target Agent is disabled: ${agentRef}`), {
                code: 'AGENT_DISABLED',
                proven: 'zero_byte',
              })
            }
          } catch (lookupError) {
            if (lookupError?.code === 'AGENT_DISABLED') throw lookupError
          }
        }
        throw error
      }
    }
    // Three-layer token budget admission happens before process start or inbox mutation.
    const admission = typeof admitDelivery === 'function' ? admitDelivery(req, agent.id) : { tokens: 0 }
    // HR_RESET_AND_RESUME_V1: managed background delivery checks all fences.
    recoveryAdmission.assertUnfenced(agent.id, { plane: 'managed_tx' })
    // CLAUSE-PROC-BOUNDED rule 8: reconciliation capacity is checked BEFORE
    // spawn/write — an exhausted store must never cost a spawn or a prompt
    // byte (§10.3 ROUTER_GLOBAL_RECONCILIATION_CAP: S/W = 0/0).
    if (sessionMode === 'main' && typeof maybeRolloverStaleMain === 'function') {
      await maybeRolloverStaleMain(agent.id)
    }
    reconciliationStore.assertMintCapacity(agent.id)
    // Session resolution: 'main' is the fixed V0 cross-job session; 'fresh'
    // maps (agentId, requestId) -> a minted native session id, durably. The
    // mint runs INSIDE the store's mutation queue (read-or-mint is atomic:
    // two concurrent first deliveries of the same requestId converge on one
    // session; the collision loop only guards the astronomically unlikely
    // hash clash between two different requestIds).
    const sessionId = sessionMode === 'main'
      ? 'main'
      : (await store.freshSessionFor(agent.id, requestId, (used) => {
          const digest = createHash('sha256').update(`${agent.id}\u0000${requestId}`).digest('hex')
          const base = `fresh-${digest.slice(0, 32)}`
          let id = base
          let n = 0
          while (used.has(id)) id = `${base}-${++n}`
          return id
        })).sessionId
    const started = Date.now()
    // AGENT_CORE_BINDING_WORKSPACE_V1: Delivery V0 has no ChannelConversation
    // and therefore no Binding — the Default Workspace Rule applies
    // mechanically (agent default workspace), passed as the per-session cwd
    // exactly like the turn path (R1/R2/R3 enforced in the demo-server seam).
    const workspacePath = workspaceBootstrap.resolveWorkspace(agent.id)
    // Unified route-attempt seam (CTR-IMPL-002), admission variant: hop only
    // on proven-no-admission failures; `accepted: true` (inbox accept) ends
    // the chain — anything after it is in the STOP_CHAIN domain.
    // callerCorrelation: the Delivery V0 requestId becomes the exact
    // secondary index (occurrenceId/runId absent) so callers can restore the
    // reconciliationHandle after losing their in-memory reference (C-010).
    const receipt = await routeChain.admitWithRouteChain(agent.id, {
      sessionId,
      message,
      opts: {
        cwd: workspacePath,
        trafficPlane: 'managed_tx',
        callerCorrelation: { requestId },
        ...(messageOrigin === undefined ? {} : { messageOrigin }),
      },
    })
    deliveries.push({
      requestId,
      agentId: agent.id,
      sessionMode,
      sessionId,
      messageId: receipt.messageId,
      acceptedAt: new Date().toISOString(),
      ms: Date.now() - started,
      admittedTokens: admission.tokens,
    })
    log.log(`deliver accepted: agent ${agent.id} session ${sessionId} requestId ${requestId.slice(0, 24)}... (${receipt.messageId}) in ${Date.now() - started}ms`)
    return {
      accepted: true,
      sessionId,
      messageId: receipt.messageId,
      ...(receipt.status === undefined ? {} : { status: receipt.status }),
      ...(receipt.reconciliationHandle === undefined ? {} : { reconciliationHandle: receipt.reconciliationHandle }),
      ...(receipt.evidence === undefined ? {} : { evidence: receipt.evidence }),
    }
  }

  function deliveriesSnapshot() {
    return deliveries.map(d => ({ ...d }))
  }

  /**
   * HR_RESET_AND_RESUME_V1 admin surface: the explicit, idempotent,
   * durably persisted administrator declaration that an Agent's current
   * stuck outcome_unknown turns are ABANDONED. It unblocks only NEW-request
   * admission for THIS agent (same entry); the old records stay blocked +
   * fenced + unknown forever, keep resolving their correlation entries
   * (no-replay), and later evidence still settles those exact handles only.
   * @param {{agentId:string, declarationId:string}} declaration
   * @returns {{agentId:string, declarationId:string, abandonedHandles:string[]}}
   */
  function abandonPendingTurns(declaration) {
    const result = reconciliationStore.declareAdminAbandonment?.(declaration)
    if (result === undefined) {
      throw new TypeError('agent-router: reconciliation store does not support admin abandonment')
    }
    log.log(`admin abandonment declared: agent ${declaration?.agentId} declaration ${declaration?.declarationId} handles [${result.abandonedHandles.join(', ')}]`)
    return result
  }

  return { onIngress, onAuthenticatedFeishuIngress, deliver, deliveriesSnapshot, abandonPendingTurns, dispose: lateReplies.dispose }
}
