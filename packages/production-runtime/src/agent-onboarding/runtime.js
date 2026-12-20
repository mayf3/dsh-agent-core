/**
 * @agent-core/production-runtime/src/agent-onboarding/runtime.js —
 * Control-plane LOCAL provider for `agent.onboarding` (HR_AGENT_ONBOARDING_GLUE_V1).
 *
 * Composes ONLY existing Agent Core authorities — zero duplicate state:
 *   - agentDefinition   (existence & enabled check)
 *   - feishu            (single shared bot: createChat + getAppInfo)
 *   - workspaceBootstrap (per-agent workspace directory + AGENTS.md)
 *   - router            (BindingStore via switchAgent + bindingsSnapshot)
 *   - model overrides   (agent-model-overrides.json + routingConfig.publish())
 *   - native-conversation auth config (0600 atomic tmp+rename, validated via validateConfig)
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AGENTS_TEMPLATE } from '../../../workspace-bootstrap/src/index.js'
import { loadConversationConfig, validateConfig } from '../../../product-api/src/conversation/auth.js'

const FEISHU_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]+$/
const FEISHU_BINDING_PREFIX = 'feishu:'

function err(code, detail) {
  return { ok: false, error: { code, detail } }
}

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new TypeError(`agent-onboarding: ${field} must be a non-empty string`), {
      code: 'invalid_arguments',
    })
  }
  return value.trim()
}

function resolveEnabledAgent(definition, agentId) {
  let agent
  try {
    agent = definition.getAgent(agentId)
  } catch (error) {
    if (error?.code === 'AGENT_NOT_FOUND') {
      throw Object.assign(new Error(`agent-onboarding: agent not found: ${agentId}`), { code: 'agent_not_found' })
    }
    throw error
  }
  if (agent.disabled === true) {
    throw Object.assign(new Error(`agent-onboarding: agent is disabled: ${agentId}`), { code: 'agent_not_found' })
  }
  return agent
}

function findExistingFeishuBinding(router, agentId) {
  const bindings = typeof router?.bindingsSnapshot === 'function' ? router.bindingsSnapshot() : []
  return bindings.find(
    (row) => row?.activeAgentId === agentId
      && typeof row?.channelConversationId === 'string'
      && row.channelConversationId.startsWith(FEISHU_BINDING_PREFIX),
  )
}

export function createAgentOnboardingHandlers({
  definition,
  router,
  feishu,
  workspaceBootstrap,
  nativeConversationAuthConfigFile,
  modelOverridesFile,
  routingConfig,
  log,
}) {
  let nativeConfigQueue = Promise.resolve()
  let modelOverridesQueue = Promise.resolve()

  async function bindChatToAgent(agentId, chatId) {
    const ensured = await workspaceBootstrap.ensure(agentId)
    const ccId = router.channelConversationId('feishu', chatId)
    const binding = await router.switchAgent(ccId, agentId, {
      targetSessionId: 'main',
      workspace: null,
    })
    return {
      agentId,
      chatId,
      bindingId: binding.channelConversationId,
      activeSessionId: binding.activeSessionId,
      workspacePath: ensured.workspace,
      dshHome: ensured.dshHome,
    }
  }

  const handlers = {
    async create_feishu_group_and_bind(args) {
      try {
        const agentId = requireNonEmptyString(args?.agentId, 'agentId')
        const groupName = requireNonEmptyString(args?.groupName, 'groupName')
        resolveEnabledAgent(definition, agentId)

        // Idempotency: if this agent already has a Feishu group binding, reuse it
        // instead of creating duplicate Feishu groups on workflow retry.
        const existing = findExistingFeishuBinding(router, agentId)
        if (existing !== undefined) {
          const ensured = await workspaceBootstrap.ensure(agentId)
          const chatId = existing.channelConversationId.slice(FEISHU_BINDING_PREFIX.length)
          return {
            ok: true,
            result: {
              alreadyBound: true,
              agentId,
              chatId,
              bindingId: existing.channelConversationId,
              activeSessionId: existing.activeSessionId,
              workspacePath: ensured.workspace,
            },
          }
        }

        if (feishu === undefined || typeof feishu.createChat !== 'function') {
          return err('feishu_unavailable', 'Feishu connector is not mounted or does not expose createChat')
        }

        let inviteUserIds = Array.isArray(args?.inviteUserIds)
          ? args.inviteUserIds.filter((id) => typeof id === 'string' && id.trim() !== '').map((id) => id.trim())
          : []
        const userIdType = args?.userIdType ?? 'open_id'
        if (!['open_id', 'user_id', 'union_id'].includes(userIdType)) {
          return err('invalid_arguments', `invalid userIdType: ${JSON.stringify(userIdType)}`)
        }
        if (inviteUserIds.length === 0 && typeof feishu.getAppInfo === 'function') {
          try {
            const appInfo = await feishu.getAppInfo({ userIdType })
            if (typeof appInfo?.ownerId === 'string' && appInfo.ownerId.trim() !== '') {
              inviteUserIds = [appInfo.ownerId.trim()]
            }
          } catch (error) {
            log?.warn?.(`[agent-onboarding] getAppInfo failed (continuing without default invite): ${error?.message ?? error}`)
          }
        }

        const created = await feishu.createChat({
          name: groupName,
          ...(typeof args?.description === 'string' && args.description.trim() !== ''
            ? { description: args.description.trim() }
            : {}),
          ...(inviteUserIds.length > 0 ? { inviteUserIds, userIdType } : {}),
          chatMode: 'group',
          chatType: 'private',
        })
        const chatId = typeof created?.chatId === 'string' ? created.chatId.trim() : ''
        if (!FEISHU_CHAT_ID_RE.test(chatId)) {
          return err('feishu_unavailable', `Feishu createChat returned invalid chatId: ${JSON.stringify(chatId)}`)
        }

        const bound = await bindChatToAgent(agentId, chatId)
        log?.log?.(`[agent-onboarding] created Feishu group ${chatId} and bound to ${agentId}`)
        return {
          ok: true,
          result: {
            alreadyBound: false,
            ...bound,
            invitedCount: inviteUserIds.length,
          },
        }
      } catch (error) {
        if (error?.code === 'invalid_arguments' || error?.code === 'agent_not_found') {
          return err(error.code, error.message)
        }
        return err('feishu_unavailable', error?.message ?? 'failed to create and bind Feishu group')
      }
    },

    async bind_existing_feishu_group(args) {
      try {
        const agentId = requireNonEmptyString(args?.agentId, 'agentId')
        const chatId = requireNonEmptyString(args?.chatId, 'chatId')
        if (!FEISHU_CHAT_ID_RE.test(chatId)) {
          return err('invalid_arguments', `chatId must match oc_* (got ${JSON.stringify(chatId)})`)
        }
        resolveEnabledAgent(definition, agentId)
        const bound = await bindChatToAgent(agentId, chatId)
        log?.log?.(`[agent-onboarding] bound existing Feishu group ${chatId} to ${agentId}`)
        return { ok: true, result: bound }
      } catch (error) {
        if (error?.code === 'invalid_arguments' || error?.code === 'agent_not_found') {
          return err(error.code, error.message)
        }
        return err('validation_error', error?.message ?? 'failed to bind existing Feishu group')
      }
    },

    async seed_workspace_agents_md(args) {
      try {
        const agentId = requireNonEmptyString(args?.agentId, 'agentId')
        const content = requireNonEmptyString(args?.content, 'content')
        const overwrite = args?.overwrite === true
        resolveEnabledAgent(definition, agentId)

        const ensured = await workspaceBootstrap.ensure(agentId)
        const agentsMdPath = join(ensured.workspace, 'AGENTS.md')
        if (!overwrite && existsSync(agentsMdPath)) {
          const current = readFileSync(agentsMdPath, 'utf8')
          if (current.trim() !== '' && current !== AGENTS_TEMPLATE) {
            return err('already_exists', `AGENTS.md already has custom content for ${agentId} (pass overwrite: true to replace)`)
          }
        }
        const normalized = content.endsWith('\n') ? content : `${content}\n`
        const tmp = `${agentsMdPath}.tmp.${process.pid}.${Date.now()}`
        try {
          await writeFile(tmp, normalized, { encoding: 'utf8' })
          await rename(tmp, agentsMdPath)
        } catch (writeError) {
          await rm(tmp, { force: true }).catch(() => {})
          throw writeError
        }
        return {
          ok: true,
          result: {
            agentId,
            workspacePath: ensured.workspace,
            agentsMdPath,
            bytes: Buffer.byteLength(normalized, 'utf8'),
          },
        }
      } catch (error) {
        if (error?.code === 'invalid_arguments' || error?.code === 'agent_not_found') {
          return err(error.code, error.message)
        }
        return err('validation_error', error?.message ?? 'failed to write AGENTS.md')
      }
    },

    async register_model_route(args) {
      const run = modelOverridesQueue.then(async () => {
        try {
          const agentId = requireNonEmptyString(args?.agentId, 'agentId')
          const primary = typeof args?.primary === 'string' && args.primary.trim() !== ''
            ? args.primary.trim()
            : 'luna'
          const fallbacks = Array.isArray(args?.fallbacks)
            ? args.fallbacks.filter((k) => typeof k === 'string' && k.trim() !== '').map((k) => k.trim())
            : []
          resolveEnabledAgent(definition, agentId)

          if (typeof modelOverridesFile !== 'string' || modelOverridesFile.trim() === '') {
            return err('config_unavailable', 'agent-model-overrides.json path is not configured')
          }
          if (!existsSync(modelOverridesFile)) {
            return err('config_unavailable', `model overrides file not found: ${modelOverridesFile}`)
          }

          const fileMode = statSync(modelOverridesFile).mode & 0o777
          const raw = readFileSync(modelOverridesFile, 'utf8')
          const doc = JSON.parse(raw)
          if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
            return err('config_unavailable', 'model overrides file must be a JSON object')
          }
          const catalog = doc.routeCatalog && typeof doc.routeCatalog === 'object' ? doc.routeCatalog : {}
          if (!Object.hasOwn(catalog, primary)) {
            return err('validation_error', `unknown primary route ${JSON.stringify(primary)} (not in routeCatalog)`)
          }
          for (const fb of fallbacks) {
            if (!Object.hasOwn(catalog, fb)) {
              return err('validation_error', `unknown fallback route ${JSON.stringify(fb)} (not in routeCatalog)`)
            }
          }
          if (doc.overrides === undefined || doc.overrides === null || typeof doc.overrides !== 'object' || Array.isArray(doc.overrides)) {
            doc.overrides = {}
          }

          const desired = { model: { fallbacks, primary } }
          const existing = doc.overrides[agentId]
          const unchanged = existing !== undefined
            && existing?.model?.primary === primary
            && Array.isArray(existing?.model?.fallbacks)
            && existing.model.fallbacks.length === fallbacks.length
            && existing.model.fallbacks.every((v, i) => v === fallbacks[i])

          if (!unchanged) {
            doc.overrides[agentId] = desired
            const tmp = `${modelOverridesFile}.tmp.${process.pid}.${Date.now()}`
            try {
              await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: fileMode })
              await rename(tmp, modelOverridesFile)
            } catch (writeError) {
              await rm(tmp, { force: true }).catch(() => {})
              throw writeError
            }
          }

          let publishDecision = null
          if (typeof routingConfig?.publish === 'function') {
            const event = routingConfig.publish()
            publishDecision = event?.decision ?? null
          }

          log?.log?.(`[agent-onboarding] registered model route ${agentId} -> ${primary} (unchanged=${unchanged}, publish=${publishDecision})`)
          return {
            ok: true,
            result: {
              agentId,
              primary,
              fallbacks,
              added: existing === undefined,
              updated: !unchanged,
              publishDecision,
            },
          }
        } catch (error) {
          if (error?.code === 'invalid_arguments' || error?.code === 'agent_not_found') {
            return err(error.code, error.message)
          }
          return err('validation_error', error?.message ?? 'failed to register model route')
        }
      })
      modelOverridesQueue = run.then(() => undefined, () => undefined)
      return run
    },

    async register_native_conversation_target(args) {
      const run = nativeConfigQueue.then(async () => {
        try {
          const agentId = requireNonEmptyString(args?.agentId, 'agentId')
          const principalId = requireNonEmptyString(args?.principalId, 'principalId')
          const domainId = typeof args?.domainId === 'string' && args.domainId.trim() !== ''
            ? args.domainId.trim()
            : 'personal-workbench'
          resolveEnabledAgent(definition, agentId)

          if (typeof nativeConversationAuthConfigFile !== 'string' || nativeConversationAuthConfigFile.trim() === '') {
            return err('config_unavailable', 'native-conversation authConfigFile is not configured')
          }

          let bindingId = typeof args?.bindingId === 'string' && args.bindingId.trim() !== ''
            ? args.bindingId.trim()
            : undefined
          if (bindingId === undefined) {
            const existing = findExistingFeishuBinding(router, agentId)
            if (existing === undefined) {
              return err('binding_not_found', `no Feishu binding found for ${agentId}; bind a group first or pass bindingId`)
            }
            bindingId = existing.channelConversationId
          }

          const loaded = loadConversationConfig(nativeConversationAuthConfigFile)
          if (loaded === null) {
            return err('config_unavailable', `cannot load private native-conversation config at ${nativeConversationAuthConfigFile}`)
          }
          const config = structuredClone(loaded)
          if (!Array.isArray(config.clients) || config.clients.length === 0) {
            return err('config_unavailable', 'native-conversation config has no clients')
          }

          const targetClient = typeof args?.clientId === 'string' && args.clientId.trim() !== ''
            ? config.clients.find((c) => c?.clientId === args.clientId.trim())
            : config.clients[0]
          if (targetClient === undefined) {
            return err('config_unavailable', `native-conversation client not found: ${args?.clientId}`)
          }

          const existingTarget = targetClient.targets.find((t) => t?.agent_id === agentId)
          if (existingTarget !== undefined) {
            if (existingTarget.binding_id === bindingId && existingTarget.principal_id === principalId) {
              return {
                ok: true,
                result: {
                  agentId,
                  principalId,
                  bindingId,
                  domainId: existingTarget.domain_id,
                  clientId: targetClient.clientId,
                  added: false,
                },
              }
            }
            existingTarget.principal_id = principalId
            existingTarget.binding_id = bindingId
            existingTarget.domain_id = domainId
          } else {
            targetClient.targets.push({
              agent_id: agentId,
              principal_id: principalId,
              domain_id: domainId,
              binding_id: bindingId,
              routing_version: '1',
            })
          }

          // Fail-closed validation against the exact product-api schema before writing.
          validateConfig(config)

          const tmp = `${nativeConversationAuthConfigFile}.tmp.${process.pid}.${Date.now()}`
          try {
            await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
            await rename(tmp, nativeConversationAuthConfigFile)
          } catch (writeError) {
            await rm(tmp, { force: true }).catch(() => {})
            throw writeError
          }

          log?.log?.(`[agent-onboarding] registered native-conversation target ${agentId} -> ${bindingId} (client=${targetClient.clientId})`)
          return {
            ok: true,
            result: {
              agentId,
              principalId,
              bindingId,
              domainId,
              clientId: targetClient.clientId,
              added: existingTarget === undefined,
            },
          }
        } catch (error) {
          if (error?.code === 'invalid_arguments' || error?.code === 'agent_not_found') {
            return err(error.code, error.message)
          }
          return err('validation_error', error?.message ?? 'failed to register native-conversation target')
        }
      })
      nativeConfigQueue = run.then(() => undefined, () => undefined)
      return run
    },
  }

  return { 'agent.onboarding': handlers }
}

export function mountAgentOnboardingRuntime({
  ctx,
  definition,
  router,
  feishu,
  workspaceBootstrap,
  nativeConversationAuthConfigFile,
  modelOverridesFile,
  routingConfig,
  log,
}) {
  const handlers = createAgentOnboardingHandlers({
    definition,
    router,
    feishu,
    workspaceBootstrap,
    nativeConversationAuthConfigFile,
    modelOverridesFile,
    routingConfig,
    log,
  })
  ctx.provide('agentOnboardingAccess', { handlers })
  return handlers
}
