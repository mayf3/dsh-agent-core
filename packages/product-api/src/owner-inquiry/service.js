import { authenticate } from './auth.js'
import { loadConfig } from './config.js'
import { deny, failure, sha256, success, validateArgs } from './protocol.js'
import { nativeResult, page } from './receipt.js'
import { inspect, verifyScope, reserve, commitResult, readResult, retireExpired } from './store.js'

function registered(definition, config) {
  let agent
  try { agent = definition.getAgent(config.agent_id) } catch { deny(404, 'NOT_FOUND_OR_NOT_VISIBLE') }
  if (agent?.id !== config.agent_id || agent.disabled !== false) deny(404, 'NOT_FOUND_OR_NOT_VISIBLE')
}

function executionTarget(config) {
  return { agentId: config.agent_id, principalId: config.principal_id, policyDigest: config.policyDigest }
}

async function eligibility(executor, config) {
  if (typeof executor?.execute !== 'function' || typeof executor.ready !== 'function') deny()
  if (await executor.ready(executionTarget(config)) !== true) deny(409, 'BUSY')
}

export function createOwnerInquiryService(options) {
  const { configFile, definition, executor, now = Date.now, requestJson } = options
  const retire = () => retireExpired(options, now())

  async function invoke(operation, body, authorization) {
    let ownId, uncertain = false
    let config, tokenUntil
    function authorize(action, checkTime = true) {
      const current = loadConfig(configFile)
      if (config.pin !== current.pin || !current.operations.includes(action)) deny(403, 'NO_ACCESS')
      if (checkTime && now() >= tokenUntil) deny(401, 'INVALID_CREDENTIAL')
      registered(definition, current)
      if (action === 'result') {
        if (now() >= current.result_until) deny(410, 'RESULT_EXPIRED')
      } else if (now() >= current.expires_at) deny(403, 'NO_ACCESS')
    }

    try {
      validateArgs(operation, body)
      config = loadConfig(configFile)
      // No credential may reach a replacement issuer or changed trust anchor.
      // Recheck after the asynchronous exchange as well.
      verifyScope(options, config)
      tokenUntil = await authenticate(config, authorization, now, requestJson)
      if (body.request_id !== config.request_id) deny(404, 'NOT_FOUND_OR_NOT_VISIBLE')
      authorize(operation)
      verifyScope(options, config)
      ownId = config.request_id
      if (operation === 'resolve' && (config.agent_id !== body.target.agent_id
          || config.task_scope_sha256 !== body.task_scope_sha256
          || config.message_sha256 !== body.message_sha256)) deny(403, 'NO_ACCESS')
      if (operation === 'send' && config.message_sha256 !== sha256(body.message)) deny(403, 'NO_ACCESS')

      uncertain = operation !== 'resolve'
      const state = inspect(options, config)
      uncertain = false
      if (operation === 'result') {
        if (!state.used) deny(404, 'NOT_FOUND_OR_NOT_VISIBLE')
        uncertain = true
        const answer = readResult(options, state.tag)
        uncertain = false
        const result = page(answer, state.tag, body.reply_cursor)
        authorize('result')
        return success(config, result)
      }
      if (state.used) deny(409, 'ALREADY_RESERVED')
      if (operation === 'send' && body.target_handle !== state.targetHandle) deny(403, 'NO_ACCESS')
      await eligibility(executor, config)
      const current = inspect(options, config)
      if (current.used || current.targetHandle !== state.targetHandle) deny(409, 'ALREADY_RESERVED')
      authorize(operation)
      if (operation === 'resolve') {
        return success(config, { target_handle: state.targetHandle, allowed_operations: ['send', 'result'] })
      }

      // The Router owns the idle/exclusive gate. Its trusted executor must claim
      // while holding that gate, then re-check at the actual native boundary.
      let claimed = false, checked = false, active = true
      function checkReservation() {
        if (!active || !claimed) deny()
        const current = inspect(options, config)
        if (!current.used || current.targetHandle !== body.target_handle) deny()
      }
      function claim() {
        if (!active || claimed) deny()
        const current = inspect(options, config)
        if (current.used) deny(409, 'ALREADY_RESERVED')
        if (current.targetHandle !== body.target_handle) deny(403, 'NO_ACCESS')
        authorize('send')
        uncertain = true
        reserve(options)
        claimed = true
        return true
      }
      function assertAuthorized() {
        checkReservation()
        authorize('send')
        checked = true
        return true
      }
      try {
        const source = await executor.execute({
          ...executionTarget(config), requestId: config.request_id, message: body.message,
          expiresAt: config.expires_at, claim, assertAuthorized,
        })
        if (!checked) deny()
        checkReservation()
        const result = nativeResult(config, state, source)
        // Delivery and eligibility to read are distinct. Save an authorized
        // report after admission expiry even if a fresh token is needed to read.
        authorize('result', false)
        commitResult(options, state.tag, result)
        const first = page(readResult(options, state.tag), state.tag)
        authorize('result')
        return success(config, first)
      } finally { active = false }
    } catch (error) {
      if (uncertain) {
        // Do not reveal even an uncertainty correlation to a revoked caller.
        try { authorize('result') } catch (revoked) { return failure(revoked) }
      }
      return failure(error, ownId, uncertain)
    } finally {
      try { retire() } catch { /* inaccessible storage is never initialized on demand */ }
    }
  }
  return { invoke, retire }
}
