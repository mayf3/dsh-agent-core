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
import { createOwnerInquiryHandler } from './owner-inquiry/runtime.js'
import z from '@deepseek-ai/schemastery'
import { mountHrEscalation } from './hr-escalation-mount.js'
import { HR_ESCALATION_WAKE_PATH, HrEscalationHttpError } from './hr-escalation-wakes.js'
export * from './hr-escalation-wakes.js'
export * from './hr-escalation-store.js'
import { handleSchedulerRequest } from './scheduler-routes.js'
import { handleSchedulerHealthRequest } from './scheduler-health-routes.js'
import { createVoiceTranscriptionHandler } from './voice-transcription.js'
import { mountOptionalHistory } from './history-mount.js'
import { normalizeWechatAppIds, verifyWechatReferer } from './wechat-guard.js'

export { normalizeWechatAppIds, verifyWechatReferer }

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
  workflowTimerEscalationEnabled: z.boolean(),
  /** Bind host. Gate 1: 127.0.0.1 only — adb reverse targets localhost. */
  host: z.string().default('127.0.0.1'),
  /** Bind port; `adb reverse tcp:<port> tcp:<port>` maps the emulator to it. */
  port: z.number().default(8787),
  /** Default Product Surface channel tag (surfaceType). Fixed 'mobile' in Gate 1. */
  channel: z.string().default('mobile'),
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
  /** Optional list of allowed surface channels (e.g. ['mobile', 'wechat_miniprogram']). */
  allowedChannels: z.array(z.string()).default([]),
  /** Optional WeChat Mini Program AppID allowlist for wechat_miniprogram requests. */
  wechatAppIds: z.array(z.string()).default([]),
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
  if (error?.code === 'FORBIDDEN_CLIENT') return 403
  if (error?.code === 'AGENT_NOT_FOUND') return 404
  if (error?.code === 'BINDING_NOT_FOUND') return 404
  if (error?.code === 'VALIDATION_ERROR') return 400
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
  const defaultChannel = config.channel ?? 'mobile'
  const allowedChannelSet = new Set(
    Array.isArray(config.allowedChannels) && config.allowedChannels.length > 0
      ? [defaultChannel, ...config.allowedChannels]
      : [defaultChannel]
  )
  const wechatAppIdSet = new Set(normalizeWechatAppIds(config.wechatAppIds))
  const cfg = {
    enabled: config.enabled ?? true,
    host: config.host ?? '127.0.0.1',
    port: Number.isFinite(config.port) ? config.port : 8787,
    channel: defaultChannel,
    allowedChannels: [...allowedChannelSet],
    wechatAppIds: [...wechatAppIdSet],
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

  const hr = mountHrEscalation(ctx, config, log)

  /**
   * Product Surface Binding scope: surfaceId -> ChannelConversation id
   * (M13). The id format is owned by the Router service — the API never
   * invents a convention of its own (sibling packages talk through
   * services, not module imports).
   */
  const resolveChannel = (rawSurfaceType) => {
    if (rawSurfaceType === undefined || rawSurfaceType === null || rawSurfaceType === '') {
      return cfg.channel
    }
    if (typeof rawSurfaceType !== 'string' || !allowedChannelSet.has(rawSurfaceType)) {
      throw Object.assign(new TypeError(`product-api: unsupported surfaceType: ${rawSurfaceType}`), {
        code: 'VALIDATION_ERROR',
      })
    }
    return rawSurfaceType
  }

  const enforceWechatGuard = (channel, headers) => {
    if (channel === 'wechat_miniprogram' && wechatAppIdSet.size > 0) {
      if (!verifyWechatReferer(headers, wechatAppIdSet)) {
        throw Object.assign(new Error('product-api: WeChat Mini Program Referer not allowlisted'), {
          code: 'FORBIDDEN_CLIENT',
        })
      }
    }
  }

  const ccIdFor = (surfaceId, channel = cfg.channel) => router.channelConversationId(channel, surfaceId)

  /** GET /v1/binding?surfaceId=[&surfaceType=] — current Binding or 404. */
  function getBinding(query, headers) {
    const surfaceId = query?.get?.('surfaceId') ?? ''
    const channel = resolveChannel(query?.get?.('surfaceType'))
    if (headers) enforceWechatGuard(channel, headers)
    const binding = router.getBinding(ccIdFor(surfaceId, channel))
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
  async function switchAgent(body, headers) {
    const surfaceId = requireString(body, 'surfaceId')
    const targetAgentId = requireString(body, 'targetAgentId')
    const channel = resolveChannel(body?.surfaceType)
    if (headers) enforceWechatGuard(channel, headers)
    if (body?.sessionId !== undefined) {
      throw Object.assign(new TypeError('product-api: sessionId is not part of the Gate 1 switch-agent contract'), {
        code: 'VALIDATION_ERROR',
      })
    }
    const binding = await router.switchAgent(ccIdFor(surfaceId, channel), targetAgentId)
    return binding
  }

  /** POST /v1/message — deliver into the surface's bound (agent, session). */
  async function sendMessage(body, headers) {
    const surfaceId = requireString(body, 'surfaceId')
    const text = requireString(body, 'text')
    const channel = resolveChannel(body?.surfaceType)
    if (headers) enforceWechatGuard(channel, headers)
    // The SAME path every entry uses (onIngress): resolve -> binding ->
    // ensureRunning -> turn -> reply. Non-feishu channels stay out of the
    // Feishu reply path.
    const result = await router.route({
      channel,
      chatId: surfaceId,
      conversationId: surfaceId,
      sender: { openId: `${channel}:${surfaceId.slice(0, 12)}` },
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
  const disabledInquiry = createOwnerInquiryHandler()
  const conversation = () => createConversationHandler({service:config.conversationService ?? ctx.get('nativeConversation')})

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    try {
      if (await (ctx.get('ownerInquiryHandler') ?? disabledInquiry)(req, res)) return
      if (await ctx.get('websiteInquiryHandler')?.(req, res)) return
      if (req.method === 'GET' && url.pathname === '/health') {
        // PRODUCT #525 P1: additive admission readiness ({configured,state}|null) — liveness `ok` unchanged; identity-free.
        json(res, 200, { ok: true, service: 'agent-core-product-api', admission: config.workflowAdmission?.admissionHealth?.() ?? null })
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
        json(res, 200, getBinding(url.searchParams, req.headers))
        return
      }
      if (req.method === 'GET' && url.pathname === '/v1/agents') {
        if (cfg.channel === 'wechat_miniprogram' && wechatAppIdSet.size > 0) {
          enforceWechatGuard('wechat_miniprogram', req.headers)
        }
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
        const binding = await switchAgent(await readBody(req), req.headers)
        json(res, 200, binding)
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/message') {
        const result = await sendMessage(await readBody(req), req.headers)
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
      // WPB R2-A port（B3）：due-wake 独立分发（loopback+digest 鉴权，no-payload）。
      if (url.pathname === '/internal/workflow/due-wake'
        && typeof ctx.get('workflowExecutionAccess')?.wakeDue === 'function') {
        try {
          const { handleWorkflowDueWakeRequest } = await import('./workflow-execution-routes.js')
          const { status, body } = handleWorkflowDueWakeRequest({
            req,
            url,
            access: ctx.get('workflowExecutionAccess') ?? null,
            wakeTokenSha256: ctx.get('workflowDueWakeTokenSha256'),
          })
          res.setHeader('Cache-Control', 'no-store')
          json(res, status, body)
        } catch (error) {
          json(res, error?.status ?? 500, errorBody(error?.code ?? 'internal', error?.status ? error.message : 'internal error'))
        }
        return
      }
      if (url.pathname === HR_ESCALATION_WAKE_PATH) {
        res.setHeader('Cache-Control', 'no-store')
        try {
          const { status, body } = await hr.handle(req, url)
          json(res, status, body)
        } catch (error) {
          if (error instanceof HrEscalationHttpError) json(res, error.status, errorBody(error.code, error.message))
          else json(res, 503, errorBody('not_ready', 'HR escalation is unavailable'))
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
        // sequence than product-api is mounted.
        try {
          const { handleWorkflowExecutionRequest } = await import('./workflow-execution-routes.js')
          const { status, body } = await handleWorkflowExecutionRequest({
            req,
            url,
            access: ctx.get('workflowExecutionAccess') ?? null,
            // WPBC-L3A T4：workflow-execution 路由优先使用独立观众验证器
            // （WORKFLOW_EXECUTION_AUTH_AUDIENCE），未配置时回退 scheduler。
            verifier: ctx.get('workflowExecutionTokenVerifier')
              ?? ctx.get('schedulerTokenVerifier') ?? null,
            // WPB R2-A port（B3）：仅暴露高熵 bearer 的摘要，子进程拿不到凭据本体。
            wakeTokenSha256: ctx.get('workflowDueWakeTokenSha256') ?? '',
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
        // HR_RESET_AND_RESUME_V1 authenticated administrator entry, generalized
        // by WPBC-UNFENCE ①A (Owner-approved 2026-12-04): targets/authorities
        // are deployment config (defaults = the original spec pin + canonical
        // CTO pair, byte-exact). The verifier follows the same request-time
        // resolution discipline as the gated families above: the deployment-
        // configured admin verifier takes precedence (its audience comes from
        // ADMIN_TURN_ABANDONMENT_AUTH_AUDIENCE — authsvc itself is never
        // modified), absent → legacy schedulerTokenVerifier. Gate first;
        // every denial is zero-mutation.
        try {
          const { handleAgentProcessAdminRequest } = await import('./agent-process-admin-routes.js')
          const { status, body } = await handleAgentProcessAdminRequest({
            req,
            url,
            router,
            verifier: ctx.get('adminTurnAbandonmentTokenVerifier') ?? ctx.get('schedulerTokenVerifier') ?? null,
          })
          json(res, status, body)
        } catch (error) {
          const status = error?.status ?? 500
          const code = error?.code ?? 'internal'
          json(res, status, errorBody(code, error?.message ?? 'internal error'))
        }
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
        : error?.code === 'FORBIDDEN_CLIENT' ? 'FORBIDDEN_CLIENT'
        : error?.code === 'BINDING_NOT_FOUND' ? 'BINDING_NOT_FOUND'
        : error?.code === 'AGENT_NOT_FOUND' ? 'AGENT_NOT_FOUND'
        : error?.code === 'VALIDATION_ERROR' ? 'VALIDATION_ERROR'
        : 'INTERNAL_ERROR', error?.message ?? String(error), error))
    }
  })

  if (!cfg.enabled) {
    log.log('disabled; no HTTP server mounted')
    return {
      enabled: false,
      channelConversationIdOf: ccIdFor,
      getBinding,
      switchAgent,
      sendMessage,
    }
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

  // History remains default-off, independently authenticated and disposable.
  mountOptionalHistory(ctx, {
    historyConfig: config.history ?? {},
    workspaceBootstrap: ctx.get('workspaceBootstrap'),
    router, definition, channel: cfg.channel, log,
  })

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
    hrEscalationAccess: hr.fallback,
    hrEscalationStartupRecovery: hr.fallback?.startupRecovery ?? null,
  }
  ctx.provide('productApi', service)
  return service
}
