/**
 * @agent-core/broker/src/gateway.js — parent-side trusted broker GATEWAY
 * (trusted credential broker model).
 *
 * Lives IN-PROCESS inside the trusted Router / control-plane parent (the
 * deployment runs that parent at authsvc/uid 505; the same process also owns
 * the 505-private credential store). The child never talks to this boundary
 * directly: it only reaches it through the parent-RPC relay
 * (`agent-core/broker`), and the Router dispatches with the ACTUAL
 * proc.agentId — the caller identity is decided here from the trusted
 * process relationship, never from anything the child says.
 *
 * Per call:
 *   1. capabilityId -> manifest (http-bound only; everything else fails
 *      closed as unsupported);
 *   2. agentId -> MachineClient credential from the 505-private store
 *      (re-read per call for rotation; missing entry fails closed with
 *      credential_unavailable);
 *   3. REUSE the existing generic authorized HTTP transport
 *      (client_credentials -> token cache -> pinned downstream fetch), one
 *      transport instance per agentId so the token cache is shared per
 *      agent and never across identities;
 *   4. return the identical wire shape the local transport would have
 *      produced ({ ok, result } | { ok:false, error:{code,status?,detail?} }).
 *
 * Child-supplied identity fields (agentId / principalId / clientId / scope /
 * audience / Authorization) are NEVER read — if present they are ignored
 * (and logged) by the caller.
 */

import { COMPLETE_BODY_ID, completeFailure } from './capabilities/workflow-definition-read/complete-contract.js'
import { readCompleteBody } from './capabilities/workflow-definition-read/complete-reader.js'
import { createHttpTransport, createHttpHandlers, requestAccessToken } from './transport.js'
import { beforeDispatchRefusal } from './transport/http.js'
import { validateHttpReadProjectionSource } from './transport/body-projection.js'
import { buildTargetMap } from './targets.js'
import { invoke, validateInvocation } from './mapping.js'
import { sanitizeDispatchStatusError } from './agent-session-status-result.js'
import { loadCredentialFor } from './credential-store.js'
import { validateSchedulerTrustedContext } from './scheduler-validation.js'
import { prepareWorkflowDraft } from './capabilities/workflow/linear-authoring.js'
import { prepareTechnicalOffer } from './capabilities/workflow/technical-offer.js'
import { routeOwnerObligation } from './capabilities/workflow/owner-obligation-guard.js'
import { workflowExecuteManifest } from './capabilities/workflow/execute.js'
import { workflowOwnerObligationManifest } from './capabilities/workflow/owner-obligation.js'
import { workflowReadAction } from './capabilities/workflow/delegated-read.js'

/**
 * Create the in-process broker gateway.
 *
 * @param {object} opts
 * @param {Array<object>} opts.manifests - capability manifests (http-bound
 *   ones are executable over the transport; `local` ones are executed
 *   in-process against `localHandlers`; anything else fails closed as
 *   unsupported).
 * @param {Array<object>} opts.targets - pinned target registry
 *   (origin + audience).
 * @param {string} opts.authServiceOrigin - token endpoint origin.
 * @param {string | undefined} opts.credentialsFile - ABSOLUTE path of the
 *   505-private credential store (AGENT_CORE_CREDENTIALS_FILE); absent =>
 *   every call fails closed.
 * @param {Record<string, Record<string, Function>>} [opts.localHandlers] -
 *   AGENT_DEFINITION_ACCESS_V1: handler maps for LOCAL (in-process)
 *   capabilities, keyed by capabilityId then operation name. Each operation
 *   is async (args, { agentId }) -> broker envelope. Injected by the
 *   control-plane composition (the `agentDefinitionAccess` service); when
 *   absent, local capabilities fail closed as unsupported.
 * @param {() => Record<string, Record<string, Function>>} [opts.localHandlerResolver] -
 *   alternative to localHandlers: resolved at EXECUTE time (when every
 *   composition row is active) — the loader applies sibling rows
 *   concurrently, so reading a sibling's service at APPLY time would race.
 *   `localHandlers` wins when both are provided.
 * @param {({capabilityId:string, operation:string, agentId:string,
 *   code:string}) => void} [opts.auditDenial] - optional L0 evidence hook
 *   (AGENT_CORE_AGENT_SESSION_MESSAGING_V1 R12): invoked for LOCAL-capability
 *   denials that occur BEFORE the local handler runs (missing handler,
 *   credential, grant). The denial result itself is never altered by this
 *   hook — a broken audit sink must not change authorization outcomes; the
 *   composition decides which capability ids are recorded.
 * @param {(msg: string) => void} [opts.log] - parent log sink.
 * @returns {{ execute(call: {capabilityId:string, operation:string,
 *   args:object}, ctx: {agentId:string}): Promise<object> }}
 */
export function createBrokerGateway(options) {
  return assembleGateway(options)
}

/** Dedicated parent-only composition. No credentialsFile, fallback transports,
 * dynamic route registry, local handlers, or request-selected dependencies.
 * Keep validation, authorization, Owner preflight and retry behavior shared.
 */
export function createIsolatedWorkflowGateway({ authServiceOrigin, resolveWorkflowProvenance, credential, fetchImpl }) {
  if (![resolveWorkflowProvenance, credential, fetchImpl].every(f => typeof f === 'function') ||
      !/^https:\/\/127\.0\.0\.1:[0-9]+$/.test(authServiceOrigin)) throw new TypeError('isolated gateway')
  const only = (m, name) => ({ ...m, operations: m.operations.filter(o => o.name === name) })
  return assembleGateway({
    manifests: [only(workflowExecuteManifest, 'transition'), only(workflowOwnerObligationManifest, 'read')],
    targets: [{ targetId: 'svc-workflow', allowedOrigin: 'https://svc.private', audience: 'svc-workflow' }],
    authServiceOrigin, resolveWorkflowProvenance,
  }, { credential, fetchImpl })
}

function assembleGateway({
  manifests,
  targets,
  authServiceOrigin,
  credentialsFile,
  localHandlers,
  localHandlerResolver,
  auditDenial,
  resolveWorkflowProvenance,
  workflowReadGuard,
  t3Guard,
  log = () => {},
}, isolated) {
  const targetMap = buildTargetMap(targets)
  const resolveCredential = isolated?.credential ?? (agentId => loadCredentialFor(credentialsFile, agentId))
  const byCapability = new Map()
  for (const manifest of manifests) {
    const hasHttp = Array.isArray(manifest.operations) && manifest.operations.some((o) => o && o.http)
    const isLocal = manifest?.local !== undefined
    if (hasHttp || isLocal) byCapability.set(manifest.id, manifest)
  }
  for (const manifest of byCapability.values()) {
    for (const operation of manifest.operations || []) {
      const issue = validateHttpReadProjectionSource(operation.http || {}, operation.arguments?.properties || {}, byCapability)
      if (issue) throw new Error(`invalid read projection in ${manifest.id}.${operation.name}: ${issue}`)
    }
  }

  /**
   * The local handler map for one call. `localHandlers` (static injection)
   * wins; otherwise the resolver is consulted at EXECUTE time — by then the
   * whole composition is active, so sibling services are available without
   * racing the loader.
   */
  function handlersForCall() {
    if (localHandlers !== undefined) return localHandlers
    if (localHandlerResolver !== undefined) {
      const resolved = localHandlerResolver()
      return resolved ?? {}
    }
    return {}
  }

  function localHandlerFor(handlers, manifest, operation) {
    return handlers[manifest.id]?.[operation]
  }

  /** L0 pre-handler denial evidence (see auditDenial above): best-effort,
   *  never throws, never rewrites the denial it observes. */
  function noteDenial(manifest, operation, agentId, code) {
    if (typeof auditDenial !== 'function') return
    try {
      auditDenial({ capabilityId: manifest.id, operation, agentId, code })
    } catch (cause) {
      log(`[broker-gateway] auditDenial hook failed for ${manifest.id}.${operation}: ${cause?.message ?? cause}`)
    }
  }

  const schedulerMutations = new Set(['create', 'update', 'enable', 'disable', 'remove', 'clone_disabled'])
  const schedulerContextFields = [
    'callerAgentId', 'processGeneration', 'turnExecutionId',
    'channelNamespace', 'channelConversationId', 'feishuChatId',
    'feishuConversationId', 'feishuMessageId',
  ]

  /**
   * Per-caller scheduler mutation readiness (SCHEDULER_CONTROL_PLANE_RELIABILITY_V1
   * §5.3): the parent is the SINGLE readiness authority. Read per call (the
   * credential store is re-read anyway) so a rotation/entry fix takes effect
   * without restart. Never returns or logs credential bytes.
   */
  function schedulerMutationReady(agentId) {
    if (credentialsFile === undefined || credentialsFile === '') return false
    try {
      return loadCredentialFor(credentialsFile, agentId) !== undefined
    } catch {
      return false
    }
  }

  /**
   * Read-only capability-discovery answer (§5.3.1 seam): one new op on the
   * EXISTING `agent-core/broker` rpc method. Booleans only — never credential
   * material, never store contents. Requires the caller agentId (the Router
   * always supplies it); anything else fails closed as unsupported.
   */
  function availabilitySnapshot(agentId) {
    const schedulerReady = schedulerMutationReady(agentId)
    const schedulerOps = {}
    for (const op of ['create', 'update', 'enable', 'disable', 'remove', 'clone_disabled']) schedulerOps[op] = schedulerReady
    const selfOpsHandlers = handlersForCall().self_ops ?? {}
    const selfOpsReady = typeof agentId === 'string' && agentId !== ''
      && typeof selfOpsHandlers.status === 'function'
      && typeof selfOpsHandlers.reconcile_turn === 'function'
      && typeof selfOpsHandlers.job_disposition === 'function'
    return {
      availabilityVersion: 1,
      credentialsFileConfigured: credentialsFile !== undefined && credentialsFile !== '',
      capabilities: {
        scheduler: { ready: schedulerReady, operations: schedulerOps },
        self_ops: {
          ready: selfOpsReady,
          operations: { status: selfOpsReady, reconcile_turn: selfOpsReady, job_disposition: selfOpsReady },
        },
      },
    }
  }

  /** Flatten only Router-owned, allowlisted active-ingress leaves. */
  function schedulerTrustedContext(context, agentId) {
    const ingress = context?.ingressContext
    const violations = []
    if (ingress !== undefined && (ingress === null || typeof ingress !== 'object' || Array.isArray(ingress))) {
      violations.push('trusted ingressContext must be an object')
    }
    const usableIngress = ingress && typeof ingress === 'object' && !Array.isArray(ingress) ? ingress : {}
    const flattened = { agentId }
    for (const field of schedulerContextFields) {
      const nested = usableIngress[field]
      const legacyFlat = context?.[field]
      if (nested !== undefined && legacyFlat !== undefined && !Object.is(nested, legacyFlat)) {
        violations.push(`trusted context ${field} conflicts with ingressContext`)
      }
      flattened[field] = nested !== undefined ? nested : legacyFlat
    }
    return { context: Object.freeze(flattened), violations }
  }

  /** One transport per agentId: shared token cache per identity, never
   *  across identities. The credential provider re-reads the store on every
   *  getCredential() so rotation is picked up without restart. */
  const transports = new Map()

  function transportFor(agentId) {
    let transport = transports.get(agentId)
    if (transport === undefined) {
      const credentialProvider = {
        getCredential: async () => resolveCredential(agentId),
      }
      transport = createHttpTransport({ credentialProvider, targets, authServiceOrigin, fetchImpl: isolated?.fetchImpl })
      transports.set(agentId, transport)
    }
    return transport
  }

  /**
   * Execute one capability call AS the actual agentId (decided by the
   * Router from the spawning relationship — never from the call payload).
   *
   * Every path requires the caller's MachineClient credential from the
   * trusted store (fail-closed identity proof). LOCAL capabilities may
   * additionally require an Auth grant: when the manifest declares
   * requiredScopes, a token for those scopes is requested from the
   * auth-service (the ONLY grant authority) — a denied request fails the
   * call closed with `access_denied` BEFORE any handler runs.
   *
   * @param {{capabilityId:string, operation:string, args:object}} call
   * @param {{agentId:string}} ctx - the ACTUAL agent of the calling child.
   * @returns {Promise<{ok:boolean, result?:unknown,
   *   error?:{code:string, status?:number, detail?:string}}>}
   */
  async function executeCore(call, context = {}) {
    const agentId = context?.agentId
    // Parent RPC always carries sourceTurnExecutionId, including when no
    // live Turn could be proved. System settle/recovery reads have no RPC.
    if (workflowReadGuard !== undefined && context && Object.hasOwn(context, 'sourceTurnExecutionId')) {
      const action = workflowReadAction(call)
      if (action) {
        // Bind the original target across asynchronous authorization. The
        // native handler still checks the caller's own grants and arguments.
        const unavailable = { ok: false, error: { code: 'authOrObsBoundary', detail: 'unavailable' } }
        try {
          call = structuredClone(call)
          const blocker = await workflowReadGuard({ context, action, instanceId: call.args?.workflowInstanceId })
          if (blocker !== null) return blocker?.ok === false ? blocker : unavailable
        } catch {
          return unavailable
        }
      }
    }
    if (call?.capabilityId === COMPLETE_BODY_ID) {
      const manifest = byCapability.get(COMPLETE_BODY_ID)
      if (!manifest) return completeFailure({ code: 'unsupported_operation' }, { errors: [{ code: 'unsupported_operation' }] })
      return readCompleteBody({ call, manifest, context, transport: transportFor(agentId) })
    }
    // ── reserved read-only discovery op (SCHEDULER_CONTROL_PLANE_RELIABILITY_V1
    //    §5.3.1): answers BEFORE any credential gate so a not-ready runtime can
    //    be discovered by children; requires only the trusted caller identity.
    if (call?.capabilityId === 'broker' && call?.operation === 'availability') {
      if (typeof agentId !== 'string' || agentId === '') {
        return { ok: false, error: { code: 'unsupported_operation', detail: 'availability requires the trusted caller agentId' } }
      }
      return { ok: true, result: availabilitySnapshot(agentId) }
    }
    const manifest = byCapability.get(call?.capabilityId)
    if (manifest === undefined) {
      return beforeDispatchRefusal(call, 'unsupported_operation', `capability not served by the gateway: ${call?.capabilityId}`)
    }
    // ── scheduler mutation readiness gate (§5.3): fail BEFORE validation,
    //    grant, handler, or store access with a deterministic, Agent-understandable
    //    reason — a not-ready runtime never presents mutations as usable.
    if (manifest.id === 'scheduler' && schedulerMutations.has(call?.operation) && !schedulerMutationReady(agentId)) {
      log(`[broker-gateway] agent ${agentId}: scheduler mutation ${call?.operation} withheld (capability not ready)`)
      return { ok: false, error: { code: 'capability_unavailable', detail: 'scheduler mutation is not ready on this runtime (credential provider unconfigured or caller unbound)' } }
    }
    const isLocal = manifest.local !== undefined
    const operation = call?.operation
    const localHandlersNow = handlersForCall()
    const localHandler = isLocal ? localHandlerFor(localHandlersNow, manifest, operation) : undefined
    if (isLocal && (typeof operation !== 'string' || localHandler === undefined)) {
      noteDenial(manifest, operation, agentId, 'unsupported_operation')
      return manifest.id === 'self_ops'
        ? { ok: false, error: { code: 'capability_unavailable', detail: 'self operations runtime provider unavailable' } }
        : { ok: false, error: { code: 'unsupported_operation', detail: `operation not served by the gateway: ${manifest.id}.${operation}` } }
    }
    if (!Array.isArray(manifest.operations)) {
      return beforeDispatchRefusal(call, 'unsupported_operation', `capability has no operations: ${manifest.id}`)
    }
    if (!isLocal && !manifest.operations.some((o) => o && o.http)) {
      return beforeDispatchRefusal(call, 'unsupported_operation', `capability not served by the gateway: ${manifest.id}`)
    }

    let trustedContext = Object.freeze({ ...context, agentId, callerAgentId: agentId })
    // Scheduler's exact object-root contract rejects absent/null args; older
    // manifests retain their historical empty-object default.
    let localArgs = manifest.id === 'scheduler' ? call?.args : (call?.args ?? {})
    if (manifest.id === 'scheduler') {
      // This is the authoritative boundary: a child can bypass its own tool
      // mapper and call parent RPC directly, so repeat exact validation here
      // before credential, grant, handler, or store access.
      const validated = validateInvocation(manifest, { operation, args: localArgs })
      if (!validated.ok) return validated

      // Router calls the gateway as { agentId, ingressContext }. Flatten only
      // the active, allowlisted ingress leaves; never forward the nested bag or
      // derive identity from model/business args. Legacy flat trusted callers
      // remain supported, but a nested/flat disagreement fails closed.
      const flattened = schedulerTrustedContext(context, agentId)
      if (flattened.violations.length > 0) {
        return { ok: false, error: { code: 'invalid_arguments', detail: flattened.violations.join('; ') } }
      }
      trustedContext = flattened.context
      const contextViolations = validateSchedulerTrustedContext(trustedContext, validated.args)
      if (contextViolations.length > 0) {
        return { ok: false, error: { code: 'invalid_arguments', detail: contextViolations.join('; ') } }
      }
      localArgs = validated.args
    }
    if (manifest.id === 'self_ops') {
      if (typeof agentId !== 'string' || agentId === '') {
        return { ok: false, error: { code: 'capability_unavailable', detail: 'trusted caller unavailable' } }
      }
      const validated = validateInvocation(manifest, { operation, args: call?.args })
      if (!validated.ok) return validated
      localArgs = validated.args
    }
    if (manifest.id === 'fixed_operation') {
      // Authoritative boundary (mirrors self_ops): a child can bypass its own
      // tool mapper and call parent RPC directly, so repeat exact validation
      // (operation selector + pinned version/hash + closed business args)
      // before the handler runs.
      const validated = validateInvocation(manifest, { operation, args: call?.args })
      if (!validated.ok) return validated
      localArgs = validated.args
    }

    if (manifest.id === 'workflow_definition_authoring' && operation === 'replace_draft_graph') {
      const prepared = prepareWorkflowDraft(localArgs)
      if (!prepared.ok) return prepared
      localArgs = prepared.args
    }

    let credential
    // self_ops and fixed_operation are caller-runtime-scoped LOCAL fixtures
    // with no HTTP downstream — they never touch the credential store.
    const credentialFreeCapability = manifest.id === 'self_ops' || manifest.id === 'fixed_operation'
    try {
      credential = credentialFreeCapability ? undefined : resolveCredential(agentId)
    } catch (error) {
      // A broken credential store must never crash the parent RPC; fail the
      // call closed with the store error detail (never the secret).
      log(`[broker-gateway] credential store error for agent ${agentId}: ${error?.message ?? error}`)
      if (isLocal) noteDenial(manifest, operation, agentId, 'credential_unavailable')
      return beforeDispatchRefusal(call, 'credential_unavailable', error?.message ?? 'credential store error')
    }
    if (credential === undefined && !credentialFreeCapability) {
      log(`[broker-gateway] agent ${agentId}: no credential bound (fails closed)`)
      if (isLocal) noteDenial(manifest, operation, agentId, 'credential_unavailable')
      return beforeDispatchRefusal(call, 'credential_unavailable', `no MachineClient credential bound to agent ${agentId}`)
    }

    // ── LOCAL (in-process) capability: optional Auth-grant check, then the
    //    injected handler. No HTTP downstream exists. ─────────────────────
    if (isLocal) {
      const requiredScopes = Array.isArray(manifest.requiredScopes) ? manifest.requiredScopes : []
      if (requiredScopes.length > 0) {
        // The Auth grant check: obtain a token for the required scopes. The
        // auth-service decides per credential; any failure is a DENIAL.
        const resource = manifest.local?.resource
        if (typeof resource !== 'string' || resource === '') {
          return { ok: false, error: { code: 'access_denied', detail: `local capability ${manifest.id} declares requiredScopes without a local resource` } }
        }
        try {
          await requestAccessToken({
            credential,
            authServiceOrigin,
            resource,
            scope: requiredScopes.join(' '),
          })
        } catch (error) {
          log(`[broker-gateway] agent ${agentId}: ${manifest.id} grant denied: ${error?.message ?? error}`)
          const code = error?.errorCode === 'credential_invalid' ? 'credential_invalid'
            : error?.errorCode === 'transport_failure' ? 'transport_failure'
              : 'access_denied'
          noteDenial(manifest, operation, agentId, code)
          return {
            ok: false,
            error: {
              code,
              detail: `grant for ${requiredScopes.join(' ')} not available to this agent`,
            },
          }
        }
      }
      try {
        // Forward the Parent-owned invocation context, not anything from args.
        // `agentId`/`callerAgentId` are overwritten from the actual gateway
        // caller relationship and the snapshot is immutable for the handler.
        return await localHandler(localArgs, trustedContext)
      } catch (error) {
        log(`[broker-gateway] local capability ${manifest.id}.${operation} failed: ${error?.message ?? error}`)
        const uncertainMutation = manifest.id === 'scheduler'
          && schedulerMutations.has(operation)
          && error?.mutationOutcome !== 'not_committed'
        return {
          ok: false,
          error: uncertainMutation
            ? { code: 'mutation_outcome_unknown', detail: 'scheduler mutation outcome is unknown; inspect current state before any manual retry' }
            : { code: 'internal_error', detail: 'local capability failed before commit' },
        }
      }
    }

    // ── WPBC-T7: Lean oracle double-enforcement (client-side pre-flight). ─
    // Blocks escalate_to_human BEFORE any HTTP reaches svc-workflow when the
    // proven oracle (certified_preflight check-escalate) returns
    // t3_escalation_locked. Passthrough (unknown node / oracle degraded /
    // allow) defers to the AUTHORITATIVE server-side guard.
    if (t3Guard && manifest.id === 'workflow_assistance_action' && operation === 'escalate_to_human') {
      try {
        const verdict = await t3Guard.escalateToHuman(localArgs)
        if (verdict?.decision === 'blocked') {
          return {
            ok: false,
            error: {
              code: verdict.refusal.code,
              detail: `T7 oracle: node=${verdict.refusal.effect ? `effect=${verdict.refusal.effect}, ` : ''}rounds=${verdict.refusal.rounds}/${verdict.refusal.kMax} — ${verdict.refusal.hint}`,
            },
          }
        }
      } catch (error) {
        log(`[broker-gateway] t3-guard failed (${error?.message ?? error}); deferring to server-side T7 guard`)
      }
    }

    // ── HTTP-bound capability: the existing generic authorized transport. ─
    const transport = transportFor(agentId)
    const managed = await routeOwnerObligation({ call: { capabilityId: manifest.id, operation, args: localArgs }, manifest,
      context: trustedContext, resolveWorkflowProvenance, transport,
      executeRead: (readCall) => executeCore(readCall, trustedContext) })
    if (managed !== undefined) return managed
    if (manifest.id === 'workflow_assistance_action' && operation === 'decision_routing'
      && localArgs?.classification === 'TECHNICAL') {
      const validated = validateInvocation(manifest, { operation, args: localArgs })
      if (!validated.ok) return validated
      const prepared = await prepareTechnicalOffer(structuredClone(validated.args),
        readCall => executeCore(readCall, trustedContext))
      if (!prepared.ok) return prepared
      localArgs = prepared.args
    }
    const handlers = createHttpHandlers(manifest, transport, {
      executeRead: (readCall) => executeCore(readCall, trustedContext),
    })
    return invoke(manifest, handlers, { operation, args: localArgs }, {
      // The parent decides the caller; the local identity stub is unused by
      // the HTTP pipeline (identity travels in the credential, not here).
      resolvePrincipal: () => undefined,
    })
  }

  async function execute(call, context = {}) {
    if (call?.capabilityId !== 'agent_session_dispatch_status') return executeCore(call, context)
    try {
      const result = await executeCore(call, context)
      return result?.ok === false ? { ok: false, error: sanitizeDispatchStatusError(result.error) } : result
    } catch {
      return { ok: false, error: sanitizeDispatchStatusError({ code: 'internal_error' }) }
    }
  }

  return { execute }
}
