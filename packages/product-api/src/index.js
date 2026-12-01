/**
 * @agent-core/product-api — Gate 1 thin Mobile Product API (HTTP adapter).
 *
 * ONE transport for the Android Emulator local slice:
 *
 *   Android Emulator -> adb reverse -> localhost:8787 (this server)
 *     -> Router / Control Plane -> Binding -> per-agent DSH process -> reply
 *
 * The server is a THIN ADAPTER over existing Control Plane capabilities
 * (`ctx.agentRouter` domain operations + `ctx.agentDefinition` reads). It owns
 * NONE of: routing policy, process lifecycle, session selection policy
 * (switch-agent merely calls Router.switchAgent — bookmark / main decisions
 * belong to the Router), workspace / DSH_HOME / credential / memory
 * internals.
 *
 * Surface model (Gate 1 防扩张约束): surfaceType = mobile is a fixed
 * constant; surfaceId is a stable opaque id GENERATED AND PERSISTED BY THE
 * ANDROID CLIENT (first launch UUID, reused on restart). The backend never
 * interprets the id — it only consumes it as the Product Surface Binding
 * scope: `surfaceId -> ChannelConversation(channel='mobile',
 * externalId=surfaceId)` (M13), i.e. Binding key `mobile:<surfaceId>`. No
 * Surface Registry, no Device Registry, no session registry, no history,
 * no navigation stack, no DSH metadata.
 *
 * Gate 1 MAX API SURFACE (nothing else is routed):
 *
 *   GET  /v1/binding?surfaceId=<id>      current Binding | 404 BINDING_NOT_FOUND
 *   GET  /v1/agents                      registered Agents
 *   POST /v1/switch-agent                { surfaceId, targetAgentId } ONLY
 *   POST /v1/message                     { surfaceId, text } -> { reply, agentId, sessionId }
 *
 * switch-agent is targetAgentId-ONLY (merge audit FIX 2): the Mobile Gate 1
 * contract has no sessionId on the wire — the Router decides the target
 * Session (per-surface bookmark ?? main). The Router's internal explicit
 * targetSessionId seam (the DSH switch tool via parent-RPC) is untouched;
 * the Product API wire deliberately does not expose it, and a request that
 * carries sessionId is rejected with VALIDATION_ERROR.
 *
 * getMessages is deliberately NOT implemented: the synchronous
 * request -> response vertical slice returns the reply in the POST /message
 * response, so history is not a blocker (per Gate 1 brief).
 *
 * Transport posture (Gate 1): the HTTP server binds 127.0.0.1 ONLY and
 * serves exactly the Android Emulator -> adb reverse -> localhost path.
 * No auth, no TLS, no LAN exposure, no hardening.
 *
 * Errors use the frozen contract envelope: { "error": { "code", "message" } }
 * with codes from AGENT_SESSION_CHANNEL_MODEL_V1.api.json.
 */

import { createServer } from 'node:http'
import { createConversationHandler } from './conversation/http.js'
import z from '@deepseek-ai/schemastery'
import { handleSchedulerRequest } from './scheduler-routes.js'
import { handleSchedulerHealthRequest } from './scheduler-health-routes.js'
import { createVoiceTranscriptionHandler } from './voice-transcription.js'

/** Stable plugin name referenced by bundle patches. */
export const name = 'product-api'

/**
 * The Router and the Agent Definition are HARD dependencies: Cordis enters
 * waiting and re-applies this plugin once both are provided (the loader
 * applies sibling include entries concurrently, so reading them via ctx.get
 * at apply time would race — inject is the framework-blessed ordering).
 */
export const inject = ['agentRouter', 'agentDefinition']

/** Product API config. */
export const Config = z.object({
  /** Whether the HTTP server is mounted at all (control-plane opt-out). */
  enabled: z.boolean().default(true),
  /** Bind host. Gate 1: 127.0.0.1 only — adb reverse targets localhost. */
  host: z.string().default('127.0.0.1'),
  /** Bind port; `adb reverse tcp:<port> tcp:<port>` maps the emulator to it. */
  port: z.number().default(8787),
  /** Product Surface channel tag (surfaceType). Fixed 'mobile' in Gate 1. */
  channel: z.string().default('mobile'),
  /** Optional exact-generation management credential; never accepted from JSON. */
  managementToken: z.string().default(''),
  /** Principal bound to managementToken (for audit and authorization). */
  managementPrincipal: z.string().default(''),
  /**
   * PRODUCT_API_AUTHENTICATION_V1 / MOBILE_SESSION_HISTORY_V1: the dedicated
   * history-only Tailnet listener (HISTORY_LISTENER). Default OFF; the
   * loopback server above never serves the history route. The listener binds
   * the configured Tailscale address DIRECTLY (never a wildcard, never behind
   * an L7 proxy); auth config comes from PRODUCT_API_AUTH_CONFIG_FILE
   * (outside Git, restart-only generation).
   */
  history: z.object({
    enabled: z.boolean().default(false),
    /** Tailscale address to bind (e.g. the host's 100.x.y.z) — required. */
    host: z.string().default(''),
    port: z.number().default(8788),
    /** Out-of-Git auth config file; defaults to $PRODUCT_API_AUTH_CONFIG_FILE. */
    authConfigFile: z.string().default(''),
    /** tailscaled LocalAPI unix socket override (platform default otherwise). */
    tailscaledSocket: z.string().default(''),
    whoisTimeoutMs: z.number().default(1500),
  }),
})

/** JSON reply helper. */
function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** Error envelope per the frozen contract. */
function errorBody(code, message, source) {
  const body = { error: { code, message } }
  if (source?.status === 'outcome_unknown' || source?.envelope === 'outcome_unknown') {
    body.status = 'outcome_unknown'
    body.reconciliationHandle = source.reconciliationHandle
    body.deadlineAtWallMs = source.deadlineAtWallMs
    body.evidence = source.evidence
  }
  return body
}

/** Map a Router/Agent-Definition error to the contract's HTTP status. */
function httpStatusFor(error) {
  if (error?.code === 'AGENT_NOT_FOUND') return 404
  if (error?.code === 'BINDING_NOT_FOUND') return 404
  if (error?.code === 'VALIDATION_ERROR') return 400
  if (error?.code === 'MANAGEMENT_UNAUTHORIZED') return 401
  if (error?.code === 'MANAGEMENT_AUTH_UNAVAILABLE') return 503
  if (error?.code === 'EXACT_GENERATION_FENCE_MISMATCH'
      || error?.code === 'EXACT_GENERATION_CAS_CONFLICT') return 409
  if (error?.code === 'MANAGEMENT_UNAVAILABLE') return 503
  return 500
}

/** Read the whole request body (small JSON, bounded). */
function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 1_000_000) {
        rejectBody(Object.assign(new Error('request body too large'), { code: 'VALIDATION_ERROR' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') { resolveBody({}); return }
      try { resolveBody(JSON.parse(text)) } catch { rejectBody(Object.assign(new Error('body must be JSON'), { code: 'VALIDATION_ERROR' })) }
    })
    req.on('error', rejectBody)
  })
}

/** Non-empty string field validation helper. */
function requireString(body, field) {
  const value = body?.[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new TypeError(`product-api: ${field} must be a non-empty string`), { code: 'VALIDATION_ERROR' })
  }
  return value
}

/**
 * Mount the Product API HTTP server and publish `ctx.productApi`.
 * @param ctx - plugin context (must carry agentRouter + agentDefinition).
 * @param config - validated config.
 */
export function apply(ctx, config = {}) {
  // Schema defaults are applied explicitly (a raw spread of the schema
  // object does not coerce defaults — same pattern as the router).
  const cfg = {
    enabled: config.enabled ?? true,
    host: config.host ?? '127.0.0.1',
    port: Number.isFinite(config.port) ? config.port : 8787,
    channel: config.channel ?? 'mobile',
    managementToken: typeof config.managementToken === 'string' ? config.managementToken : null,
    managementPrincipal: typeof config.managementPrincipal === 'string' ? config.managementPrincipal : null,
  }
  const log = {
    log: (...args) => process.stderr.write(`[product-api] ${args.join(' ')}\n`),
    error: (...args) => process.stderr.write(`[product-api] ERROR ${args.join(' ')}\n`),
  }

  const router = ctx.get('agentRouter')
  const definition = ctx.get('agentDefinition')
  if (router === undefined) {
    throw new Error('product-api: agentRouter service not available (mount @agent-core/agent-router first)')
  }
  if (definition === undefined) {
    throw new Error('product-api: agentDefinition service not available (mount @agent-core/agent-definition first)')
  }

  /**
   * Product Surface Binding scope: surfaceId -> ChannelConversation id
   * (M13). The id format is owned by the Router service — the API never
   * invents a convention of its own (sibling packages talk through
   * services, not module imports).
   */
  const ccIdFor = (surfaceId) => router.channelConversationId(cfg.channel, surfaceId)

  /** GET /v1/binding?surfaceId= — current Binding or 404. */
  function getBinding(query) {
    const surfaceId = query?.get?.('surfaceId') ?? ''
    const binding = router.getBinding(ccIdFor(surfaceId))
    if (binding === undefined) {
      throw Object.assign(new Error(`no binding for surface: ${surfaceId}`), { code: 'BINDING_NOT_FOUND' })
    }
    return binding
  }

  /**
   * POST /v1/switch-agent — targetAgentId-ONLY (Gate 1 contract, audit
   * FIX 2). The ONLY session-selection caller here is Router.switchAgent;
   * bookmark/main decisions happen in the Router. The wire never carries
   * sessionId: the Router's internal explicit-targetSession seam (DSH
   * switch tool) stays, but the Product API rejects it.
   */
  async function switchAgent(body) {
    const surfaceId = requireString(body, 'surfaceId')
    const targetAgentId = requireString(body, 'targetAgentId')
    if (body?.sessionId !== undefined) {
      throw Object.assign(new TypeError('product-api: sessionId is not part of the Gate 1 switch-agent contract'), {
        code: 'VALIDATION_ERROR',
      })
    }
    const binding = await router.switchAgent(ccIdFor(surfaceId), targetAgentId)
    return binding
  }

  /** POST /v1/message — deliver into the surface's bound (agent, session). */
  async function sendMessage(body) {
    const surfaceId = requireString(body, 'surfaceId')
    const text = requireString(body, 'text')
    // The SAME path every entry uses (onIngress): resolve -> binding ->
    // ensureRunning -> turn -> reply. channel='mobile' keeps this surface
    // out of the Feishu reply path.
    const result = await router.route({
      channel: cfg.channel,
      chatId: surfaceId,
      conversationId: surfaceId,
      sender: { openId: `mobile:${surfaceId.slice(0, 12)}` },
      text,
    })
    if (result?.error !== undefined) throw result.error
    return {
      reply: result.reply ?? '',
      agentId: result.agentId,
      sessionId: result.sessionId,
      pid: result.pid,
      status: result.status,
      reconciliationHandle: result.reconciliationHandle,
      evidence: result.evidence,
    }
  }

  // PRODUCT_API_VOICE_TRANSCRIPTION_V1: ONE additive route with its own
  // long-lived in-process ASR engine (loaded once; see voice-transcription.js).
  const voiceTranscription = createVoiceTranscriptionHandler()
  const conversation = () => createConversationHandler({service:config.conversationService ?? ctx.get('nativeConversation')})

  function authenticateManagement(req) {
    const principal = cfg.managementPrincipal
    const token = cfg.managementToken
    if (typeof token !== 'string' || token === '' || typeof principal !== 'string'
        || !/^(?:cto|admin)(?:$|[-_:])/i.test(principal)) {
      throw Object.assign(new Error('management authentication is not configured'), { code: 'MANAGEMENT_AUTH_UNAVAILABLE' })
    }
    const authorization = req.headers.authorization
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')
        || authorization.slice(7) !== token) {
      throw Object.assign(new Error('management authentication required'), { code: 'MANAGEMENT_UNAUTHORIZED' })
    }
    return principal
  }

  async function exactGenerationRecovery(req, body) {
    const principal = authenticateManagement(req)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw Object.assign(new TypeError('management body must be an object'), { code: 'VALIDATION_ERROR' })
    }
    const keys = Object.keys(body)
    if (keys.length !== 2 || !keys.includes('agentId') || !keys.includes('generation')) {
      throw Object.assign(new TypeError('exact-generation-recovery accepts only agentId and generation; batch/all/prefix forms are forbidden'), { code: 'VALIDATION_ERROR' })
    }
    const agentId = body.agentId
    const generation = body.generation
    if (typeof agentId !== 'string' || agentId.length === 0 || agentId === 'all'
        || agentId.endsWith('*') || agentId.includes(',')) {
      throw Object.assign(new TypeError('agentId must identify exactly one Agent'), { code: 'VALIDATION_ERROR' })
    }
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw Object.assign(new TypeError('generation must be a positive safe integer'), { code: 'VALIDATION_ERROR' })
    }
    if (typeof router.operatorExactGenerationRecovery !== 'function') {
      throw Object.assign(new Error('router exact-generation recovery is unavailable'), { code: 'MANAGEMENT_UNAVAILABLE' })
    }
    const audit = {
      kind: 'operator_exact_generation_recovery', principal, agentId, generation,
      previousState: router.lifecycleSlotSnapshot?.(agentId)?.state ?? 'EMPTY',
      observedAtWallMs: Date.now(), outcome: 'rejected',
    }
    try {
      // Principal is trusted transport context, never a third recovery key.
      const result = await router.operatorExactGenerationRecovery({ agentId, generation }, {
        audit: event => log.log('exact-generation-recovery', JSON.stringify({ ...event, principal })),
      })
      if (result?.result !== 'recovered') throw new Error('router exact-generation recovery did not complete')
      // Preserve the management JSON shape. AgentProcess is an internal object,
      // and a cleared old fence alone does not mean ensureRunning succeeded.
      return { agentId, generation, cleared: true, audit: { ...audit, outcome: 'cleared' } }
    } catch (error) {
      log.log('exact-generation-recovery', JSON.stringify({ ...audit, reason: error?.code ?? 'INTERNAL_ERROR' }))
      let code
      switch (error?.code) {
        case 'INVALID_RECOVERY_REQUEST': code = 'VALIDATION_ERROR'; break
        case 'FENCE_CAS_FAILED': code = 'EXACT_GENERATION_CAS_CONFLICT'; break
        case 'RECOVERY_RECORD_NOT_FOUND':
        case 'LIVE_GENERATION_OWNERSHIP':
        case 'TERMINATION_PROOF_UNAVAILABLE':
        case 'AGENT_PROCESS_TURN_FENCED':
        case 'AGENT_PROCESS_REAPING':
        case 'AGENT_DISABLED': code = 'EXACT_GENERATION_FENCE_MISMATCH'; break
        case 'AGENT_PROCESS_DRAINING':
        case 'AGENT_PROCESS_RECOVERY_STARTUP_BLOCKED': code = 'MANAGEMENT_UNAVAILABLE'; break
        default: throw error
      }
      throw Object.assign(new Error(error.message, { cause: error }), { code })
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        json(res, 200, { ok: true, service: 'agent-core-product-api' })
        return
      }
      const conversationResult = await conversation()(req,url)
      if (conversationResult) { res.setHeader('Cache-Control','no-store'); json(res,conversationResult.status,conversationResult.body); return }
      const admission = await config.workflowAdmission?.(req, url)
      if (admission) {
        res.setHeader('Cache-Control', 'no-store')
        json(res, admission.status, admission.body)
        return
      }
      if (req.method === 'GET' && url.pathname === '/v1/binding') {
        json(res, 200, getBinding(url.searchParams))
        return
      }
      if (req.method === 'GET' && url.pathname === '/v1/agents') {
        // The wire contract keeps `avatar: null` as a CONSTANT (the old
        // registry's avatar field was dropped — no caller ever read it).
        const agents = definition.listAgents().map(a => ({
          id: a.id,
          name: a.name,
          avatar: null,
          description: a.description ?? null,
        }))
        json(res, 200, { agents })
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/switch-agent') {
        const binding = await switchAgent(await readBody(req))
        json(res, 200, binding)
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/message') {
        const result = await sendMessage(await readBody(req))
        json(res, 200, result)
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/voice/transcription') {
        await voiceTranscription.handle(req, res)
        return
      }
      if (url.pathname === '/scheduler' || url.pathname.startsWith('/scheduler/')) {
        // AGENT_CORE_SCHEDULER_RUN_HISTORY_V1: gate ALWAYS runs first
        // (R-H9), then the frozen GET-only contract (R7). The gate error
        // keeps the exact { error: { code, message } } envelope.
        try {
          const handler = url.pathname === '/scheduler/health'
            ? handleSchedulerHealthRequest
            : handleSchedulerRequest
          const { status, body } = await handler({
            // These optional services are provided later in the production
            // compose sequence than product-api is mounted. Resolve them at
            // request time so the gate sees the configured verifier instead
            // of permanently capturing the initial null values.
            req,
            url,
            history: ctx.get('schedulerHistory') ?? null,
            health: ctx.get('schedulerHealth') ?? null,
            verifier: ctx.get('schedulerTokenVerifier') ?? null,
          })
          json(res, status, body)
        } catch (error) {
          const status = error?.status ?? 500
          const code = error?.code ?? 'internal'
          json(res, status, errorBody(code, error?.message ?? 'internal error'))
        }
        return
      }
      if (url.pathname === '/workflow-execution/traces'
        || url.pathname === '/workflow-execution/kicks'
        || url.pathname === '/workflow-execution/owner-assistance-wakes'
        || url.pathname === '/workflow-execution/attention') {
        // WORKFLOW_EXECUTION_CONTROL_V1 (CTR-WEC1-003/006): the same
        // request-time resolution discipline as /scheduler/* — the access
        // service and the token verifier are provided later in the compose
        // sequence than product-api is mounted. The verifier is the WORKFLOW
        // audience verifier (aud=svc-workflow): auth-service namespace-enforces
        // scheduler-audience tokens to scheduler.* scopes, so the kicks route's
        // required workflow.execute scope can only ride a svc-workflow token.
        // Falls back to the legacy scheduler verifier when the workflow
        // verifier is not provided (older runtimes keep working).
        try {
          const { handleWorkflowExecutionRequest } = await import('./workflow-execution-routes.js')
          const { status, body } = await handleWorkflowExecutionRequest({
            req,
            url,
            access: ctx.get('workflowExecutionAccess') ?? null,
            verifier: ctx.get('workflowTokenVerifier') ?? ctx.get('schedulerTokenVerifier') ?? null,
          })
          json(res, status, body)
        } catch (error) {
          const status = error?.status ?? 500
          const code = error?.code ?? 'internal'
          json(res, status, errorBody(code, error?.message ?? 'internal error'))
        }
        return
      }
      if (url.pathname === '/agent-process/turn-abandonment') {
        // HR_RESET_AND_RESUME_V1 authenticated administrator entry: the
        // EXISTING authsvc verifier seam + the EXISTING fleet admin scope
        // workflow.admin, pinned to agt_hr-agent. Gate first; every denial
        // is zero-mutation. The router service is a hard inject here, but
        // the verifier follows the same request-time resolution discipline
        // as the gated families above.
        try {
          const { handleAgentProcessAdminRequest } = await import('./agent-process-admin-routes.js')
          const { status, body } = await handleAgentProcessAdminRequest({
            req,
            url,
            router,
            verifier: ctx.get('schedulerTokenVerifier') ?? null,
          })
          json(res, status, body)
        } catch (error) {
          const status = error?.status ?? 500
          const code = error?.code ?? 'internal'
          json(res, status, errorBody(code, error?.message ?? 'internal error'))
        }
        return
      }
      if (req.method === 'POST' && url.pathname === '/agent-process/exact-generation-recovery') {
        const result = await exactGenerationRecovery(req, await readBody(req))
        json(res, 200, result)
        return
      }
      if (['GET', 'POST'].includes(req.method ?? '')) {
        json(res, 404, errorBody('NOT_FOUND', `no such endpoint: ${req.method} ${url.pathname}`))
        return
      }
      json(res, 405, errorBody('METHOD_NOT_ALLOWED', `method not allowed: ${req.method}`))
    } catch (error) {
      log.error(`${req.method} ${url.pathname} failed: ${error?.message ?? error}`)
      json(res, httpStatusFor(error), errorBody(error?.status === 'outcome_unknown' ? 'AGENT_PROCESS_TURN_OUTCOME_UNKNOWN'
        : error?.code === 'BINDING_NOT_FOUND' ? 'BINDING_NOT_FOUND'
        : error?.code === 'AGENT_NOT_FOUND' ? 'AGENT_NOT_FOUND'
        : error?.code === 'VALIDATION_ERROR' ? 'VALIDATION_ERROR'
        : error?.code === 'MANAGEMENT_UNAUTHORIZED' ? 'MANAGEMENT_UNAUTHORIZED'
        : error?.code === 'MANAGEMENT_AUTH_UNAVAILABLE' ? 'MANAGEMENT_AUTH_UNAVAILABLE'
        : error?.code === 'EXACT_GENERATION_FENCE_MISMATCH' ? 'EXACT_GENERATION_FENCE_MISMATCH'
        : error?.code === 'EXACT_GENERATION_CAS_CONFLICT' ? 'EXACT_GENERATION_CAS_CONFLICT'
        : error?.code === 'MANAGEMENT_UNAVAILABLE' ? 'MANAGEMENT_UNAVAILABLE'
        : 'INTERNAL_ERROR', error?.message ?? String(error), error))
    }
  })

  if (!cfg.enabled) {
    log.log('disabled; no HTTP server mounted')
    return { enabled: false }
  }

  // Long turns: a message can take minutes (the router's own turn timeout
  // guards the turn); disable Node's default request/header timeouts so a
  // slow agent reply is never cut by the transport.
  server.requestTimeout = 0
  server.headersTimeout = 120000

  server.listen(cfg.port, cfg.host, () => {
    log.log(`listening on http://${cfg.host}:${cfg.port} (channel=${cfg.channel})`)
  })

  ctx.effect(() => () => {
    voiceTranscription.dispose()
    server.closeAllConnections()
    server.close()
  })

  // MOBILE_SESSION_HISTORY_V1 + PRODUCT_API_AUTHENTICATION_V1: the dedicated
  // history-only Tailnet listener. Mounted ONLY when explicitly enabled with a
  // concrete (non-wildcard) Tailscale bind address and the workspace-bootstrap
  // service present; otherwise the history route stays ABSENT (CTR-PA-009) —
  // the loopback server above is untouched either way. When mounted, the auth
  // config generation is loaded once (restart-only); an invalid/missing config
  // keeps the listener fail-closed (every class-matched request → 503
  // PRODUCT_API_AUTH_NOT_READY, CTR-PA-005/CTR-PA-007).
  const historyConfig = config.history ?? {}
  if (historyConfig.enabled === true) {
    const historyHost = historyConfig.host ?? ''
    const workspaceBootstrap = ctx.get('workspaceBootstrap')
    if (historyHost === '' || historyHost === '0.0.0.0' || historyHost === '::' || historyHost === '*') {
      log.error('history listener enabled but no Tailscale bind host configured; history route stays absent')
    } else if (workspaceBootstrap === undefined) {
      log.error('history listener enabled but workspaceBootstrap service is absent; history route stays absent')
    } else {
      Promise.all([
        import('@agent-core/session-history'),
        import('./history-listener.js'),
        import('./history-auth.js'),
      ])
        .then(([{ createSessionHistoryService }, { startHistoryListener }, {
          loadAuthConfigProfile,
          createWhoIsResolver,
          createNodeHttpWhoIsTransport,
        }]) => {
          const sessionHistory = createSessionHistoryService({
            router,
            definition,
            channel: cfg.channel,
            resolveAgentWorkspace: (agentId) => workspaceBootstrap.resolveWorkspace(agentId),
            resolveAgentHome: (agentId) => workspaceBootstrap.resolveDshHome(agentId),
          })
          const profile = loadAuthConfigProfile(
            historyConfig.authConfigFile || process.env.PRODUCT_API_AUTH_CONFIG_FILE,
          )
          if (!profile.ready) {
            log.error('history auth config not ready (PRODUCT_API_AUTH_CONFIG_FILE); listener mounted fail-closed (503)')
          }
          const resolver = createWhoIsResolver({
            socketPath: historyConfig.tailscaledSocket || undefined,
            timeoutMs: Number.isFinite(historyConfig.whoisTimeoutMs) ? historyConfig.whoisTimeoutMs : 1500,
            transport: createNodeHttpWhoIsTransport(),
          })
          const listener = startHistoryListener({
            host: historyHost,
            port: Number.isFinite(historyConfig.port) ? historyConfig.port : 8788,
            profile,
            sessionHistory,
            resolveStableNodeId: resolver,
          })
          ctx.effect(() => () => {
            listener.server.closeAllConnections()
            listener.server.close()
          })
          log.log(`history listener listening on http://${historyHost}:${historyConfig.port ?? 8788} (profile ready=${profile.ready})`)
        })
        .catch((error) => {
          log.error(`history listener failed to mount; history route stays absent: ${error?.message ?? error}`)
        })
    }
  }

  const service = {
    pluginName: name,
    /** Ops surface: the ACTUAL bound address (port 0 = ephemeral). */
    address: () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') return { host: cfg.host, port: cfg.port }
      return { host: addr.address, port: addr.port }
    },
    /** Ops surface: surface -> ChannelConversation mapping (M13). */
    channelConversationIdOf: ccIdFor,
    /** In-process equivalents (same code paths as the HTTP handlers). */
    getBinding,
    switchAgent,
    sendMessage,
  }
  ctx.provide('productApi', service)
  return service
}
