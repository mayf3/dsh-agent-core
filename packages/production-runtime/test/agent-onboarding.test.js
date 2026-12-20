import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentDefinition } from '../../agent-definition/src/definition.js'
import { createDefinitionAccessHandlers } from '../../agent-definition/src/access.js'
import { writeAgentDefinition } from '../../agent-definition/src/config.js'
import { apply as applyBootstrap } from '../../workspace-bootstrap/src/index.js'
import { BindingStore } from '../../agent-router/src/binding-store.js'
import { createBindingResolution } from '../../agent-router/src/binding-resolution.js'
import { channelConversationId } from '../../agent-router/src/channel-conversation.js'
import { loadConversationConfig, validateConfig } from '../../product-api/src/conversation/auth.js'
import { buildFeishuHandle } from '../../feishu-connector/src/index.js'
import { makeV2PreboundIngressGate } from '../src/v2-ingress-gate.js'
import { createAgentOnboardingHandlers } from '../src/agent-onboarding/runtime.js'
import { createPluginContext } from '../src/context.js'

async function makeHarness() {
  const root = mkdtempSync(join(tmpdir(), 'agent-onboarding-test-'))
  const configFile = join(root, 'agents.json')
  await writeAgentDefinition(configFile, {
    defaultAgentId: 'agt_hr-agent',
    agents: [
      { id: 'agt_hr-agent', name: 'HR Agent', description: 'HR', disabled: false },
    ],
  })
  const definition = new AgentDefinition({ configFile })
  const definitionHandlers = createDefinitionAccessHandlers({ configFile, definition })

  const ctx = createPluginContext()
  const workspaceRoot = join(root, 'workspaces')
  const agentsHome = join(root, 'homes')
  applyBootstrap(ctx, { workspaceRoot, agentsHome })
  const workspaceBootstrap = ctx.get('workspaceBootstrap')

  const bindingsStoreFile = join(root, 'bindings', 'bindings.json')
  const store = new BindingStore({ storeFile: bindingsStoreFile })
  const log = { log: () => {}, warn: () => {}, error: () => {} }
  const bindingResolution = createBindingResolution({
    agentDefinition: definition,
    workspaceBootstrap,
    store,
    cfg: { defaultAgentId: 'agt_hr-agent', defaultSessionId: 'main' },
    log,
  })
  const router = {
    channelConversationId,
    getBinding: bindingResolution.getBinding,
    switchAgent: bindingResolution.switchAgent,
    bindingsSnapshot: () => store.list(),
  }

  const configDir = join(root, 'config')
  mkdirSync(configDir, { mode: 0o700, recursive: true })
  const nativeConfigFile = join(configDir, 'native-conversation.json')
  const initialNativeConfig = {
    enabled: true,
    authServiceOrigin: 'http://127.0.0.1:4001',
    retentionMs: 86400000,
    maxRecords: 1000,
    clients: [
      {
        clientId: 'mc_test_personal',
        subject_id: 'personal-workbench',
        communication_scope_id: 'personal-workbench',
        principal_id: '00000000-0000-4000-8000-000000000001',
        operations: ['resolve', 'send', 'result'],
        targets: [
          {
            agent_id: 'agt_hr-agent',
            principal_id: '00000000-0000-4000-8000-000000000010',
            domain_id: 'personal-workbench',
            binding_id: 'feishu:oc_hr_existing',
            routing_version: '1',
          },
        ],
      },
    ],
  }
  writeFileSync(nativeConfigFile, `${JSON.stringify(initialNativeConfig, null, 2)}\n`, { mode: 0o600 })

  const createChatCalls = []
  const stubChannel = {
    on: () => {},
    getBotIdentity: () => ({ openId: 'ou_bot', name: 'Bot' }),
    createChat: async (opts) => {
      createChatCalls.push(opts)
      return { chatId: `oc_created_${createChatCalls.length}` }
    },
    getAppInfo: async () => ({ ownerId: 'ou_owner_001', appName: 'SharedBot' }),
  }
  const feishu = buildFeishuHandle({
    channel: stubChannel,
    cfg: { enabled: true, replyRenderMode: 'markdown', autoMentionTriggerSender: true },
    log: () => {},
    connect: async () => {},
  })

  const onboarding = createAgentOnboardingHandlers({
    definition,
    router,
    feishu,
    workspaceBootstrap,
    nativeConversationAuthConfigFile: nativeConfigFile,
    log,
  })['agent.onboarding']

  const gate = makeV2PreboundIngressGate({ router, workspaceBootstrap, log })
  return {
    root,
    definition,
    definitionWrite: definitionHandlers['agent.definition.write'],
    router,
    feishu,
    workspaceBootstrap,
    onboarding,
    gate,
    nativeConfigFile,
    createChatCalls,
  }
}

test('agent.definition.write supports explicit agt_* agentId, rejects duplicates, and preserves random fallback', async () => {
  const { definitionWrite, definition } = await makeHarness()

  const created = await definitionWrite.create({
    agentId: 'agt_hardware-engineer',
    name: '硬件与嵌入式工程师',
    description: 'PCB / 嵌入式硬件',
  })
  assert.equal(created.ok, true)
  assert.equal(created.result.agent.id, 'agt_hardware-engineer')
  assert.equal(definition.getAgent('agt_hardware-engineer').name, '硬件与嵌入式工程师')

  const dup = await definitionWrite.create({
    agentId: 'agt_hardware-engineer',
    name: 'Duplicate',
  })
  assert.equal(dup.ok, false)
  assert.equal(dup.error.code, 'validation_error')

  const auto = await definitionWrite.create({ name: 'Random Id Agent' })
  assert.equal(auto.ok, true)
  assert.match(auto.result.agent.id, /^agt_[a-f0-9]{32}$/)
})

test('full onboarding glue: create Feishu group, hot-admit V2 gate, seed AGENTS.md, register native-conversation target (zero restart)', async () => {
  const { definitionWrite, onboarding, gate, nativeConfigFile, createChatCalls } = await makeHarness()

  // 1. Create agent definition
  const created = await definitionWrite.create({
    agentId: 'agt_hardware-engineer',
    name: '硬件与嵌入式工程师',
    description: '负责 PCB、ESP32 与嵌入式硬件项目',
  })
  assert.equal(created.ok, true)

  // 2. Create Feishu group + bind (auto-invites app owner)
  const bound = await onboarding.create_feishu_group_and_bind({
    agentId: 'agt_hardware-engineer',
    groupName: '硬件与嵌入式工程师',
    description: '硬件与嵌入式研发专属群',
  })
  assert.equal(bound.ok, true)
  assert.equal(bound.result.alreadyBound, false)
  assert.equal(bound.result.chatId, 'oc_created_1')
  assert.equal(bound.result.bindingId, 'feishu:oc_created_1')
  assert.equal(bound.result.invitedCount, 1)
  assert.equal(createChatCalls.length, 1)
  assert.deepEqual(createChatCalls[0].inviteUserIds, ['ou_owner_001'])

  // 3. V2 ingress gate immediately admits the new group without restart
  const verdict = await gate({ conversationId: 'oc_created_1' })
  assert.equal(verdict.allowed, true)
  assert.equal(verdict.reason, 'prebound')

  // 4. Idempotent retry reuses the existing binding and does NOT create a second group
  const retry = await onboarding.create_feishu_group_and_bind({
    agentId: 'agt_hardware-engineer',
    groupName: '硬件与嵌入式工程师',
  })
  assert.equal(retry.ok, true)
  assert.equal(retry.result.alreadyBound, true)
  assert.equal(retry.result.chatId, 'oc_created_1')
  assert.equal(createChatCalls.length, 1)

  // 5. Seed AGENTS.md (overwrites default template, protects custom content unless overwrite: true)
  const seeded = await onboarding.seed_workspace_agents_md({
    agentId: 'agt_hardware-engineer',
    content: '# 硬件与嵌入式工程师\n负责 PCB 选型、原理图、固件与 BOM。',
  })
  assert.equal(seeded.ok, true)
  assert.match(readFileSync(seeded.result.agentsMdPath, 'utf8'), /硬件与嵌入式工程师/)

  const blockedOverwrite = await onboarding.seed_workspace_agents_md({
    agentId: 'agt_hardware-engineer',
    content: '# Replaced',
  })
  assert.equal(blockedOverwrite.ok, false)
  assert.equal(blockedOverwrite.error.code, 'already_exists')

  const forcedOverwrite = await onboarding.seed_workspace_agents_md({
    agentId: 'agt_hardware-engineer',
    content: '# 硬件与嵌入式工程师 v2',
    overwrite: true,
  })
  assert.equal(forcedOverwrite.ok, true)

  // 6. Register native-conversation target (auto-resolves bindingId, preserves 0600 mode, validates config)
  const reg = await onboarding.register_native_conversation_target({
    agentId: 'agt_hardware-engineer',
    principalId: '00000000-0000-4000-8000-000000000099',
  })
  assert.equal(reg.ok, true)
  assert.equal(reg.result.added, true)
  assert.equal(reg.result.bindingId, 'feishu:oc_created_1')

  const loaded = loadConversationConfig(nativeConfigFile)
  assert.ok(loaded !== null)
  const validated = validateConfig(loaded)
  assert.equal(validated.clients[0].targets.length, 2)
  assert.equal(statSync(nativeConfigFile).mode & 0o777, 0o600)

  // 7. Idempotent target registration
  const regAgain = await onboarding.register_native_conversation_target({
    agentId: 'agt_hardware-engineer',
    principalId: '00000000-0000-4000-8000-000000000099',
  })
  assert.equal(regAgain.ok, true)
  assert.equal(regAgain.result.added, false)
})

test('onboarding fails closed for unknown/disabled agents, offline Feishu, and unbound targets', async () => {
  const { definitionWrite, definition, router, workspaceBootstrap, onboarding } = await makeHarness()

  const missing = await onboarding.create_feishu_group_and_bind({
    agentId: 'agt_does_not_exist',
    groupName: 'Ghost',
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'agent_not_found')

  const created = await definitionWrite.create({
    agentId: 'agt_maker-diy-designer',
    name: '实体创客与手工设计师',
  })
  assert.equal(created.ok, true)

  // Unbound agent cannot register native-conversation target without bindingId
  const unboundReg = await onboarding.register_native_conversation_target({
    agentId: 'agt_maker-diy-designer',
    principalId: '00000000-0000-4000-8000-000000000088',
  })
  assert.equal(unboundReg.ok, false)
  assert.equal(unboundReg.error.code, 'binding_not_found')

  // Offline Feishu fails closed
  const offlineOnboarding = createAgentOnboardingHandlers({
    definition,
    router,
    feishu: undefined,
    workspaceBootstrap,
    nativeConversationAuthConfigFile: undefined,
    log: { log: () => {}, warn: () => {}, error: () => {} },
  })['agent.onboarding']

  const offlineRes = await offlineOnboarding.create_feishu_group_and_bind({
    agentId: 'agt_maker-diy-designer',
    groupName: '实体创客与手工设计师',
  })
  assert.equal(offlineRes.ok, false)
  assert.equal(offlineRes.error.code, 'feishu_unavailable')
})

test('register_model_route atomically writes luna override, preserves mode, hot-publishes, and rejects unknown routes', async () => {
  const { root, definitionWrite, definition, router, workspaceBootstrap, nativeConfigFile } = await makeHarness()
  const modelOverridesFile = join(root, 'agent-model-overrides.json')
  writeFileSync(modelOverridesFile, `${JSON.stringify({
    version: 1,
    routeCatalog: {
      luna: { model: 'gpt-5.6-luna', provider: 'openai-codex', routeKind: 'subscription' },
    },
    overrides: {
      'agt_hr-agent': { model: { fallbacks: [], primary: 'luna' } },
    },
  }, null, 2)}\n`, { mode: 0o640 })

  const publishCalls = []
  const routingConfig = {
    publish: () => {
      publishCalls.push(definition.listAgents().map((a) => a.id))
      return { decision: 'activated' }
    },
  }
  const onboarding = createAgentOnboardingHandlers({
    definition,
    router,
    feishu: undefined,
    workspaceBootstrap,
    nativeConversationAuthConfigFile: nativeConfigFile,
    modelOverridesFile,
    routingConfig,
    log: { log: () => {}, warn: () => {}, error: () => {} },
  })['agent.onboarding']

  const created = await definitionWrite.create({
    agentId: 'agt_hardware-engineer',
    name: '硬件与嵌入式工程师',
  })
  assert.equal(created.ok, true)

  // Unknown route rejected fail-closed
  const badRoute = await onboarding.register_model_route({
    agentId: 'agt_hardware-engineer',
    primary: 'does_not_exist',
  })
  assert.equal(badRoute.ok, false)
  assert.equal(badRoute.error.code, 'validation_error')
  assert.equal(publishCalls.length, 0)

  // Default luna route written and hot-published
  const ok = await onboarding.register_model_route({
    agentId: 'agt_hardware-engineer',
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.result.primary, 'luna')
  assert.equal(ok.result.added, true)
  assert.equal(ok.result.updated, true)
  assert.equal(ok.result.publishDecision, 'activated')
  assert.equal(publishCalls.length, 1)
  assert.ok(publishCalls[0].includes('agt_hardware-engineer'))
  assert.equal(statSync(modelOverridesFile).mode & 0o777, 0o640)

  const doc = JSON.parse(readFileSync(modelOverridesFile, 'utf8'))
  assert.deepEqual(doc.overrides['agt_hardware-engineer'], { model: { fallbacks: [], primary: 'luna' } })

  // Idempotent second call
  const again = await onboarding.register_model_route({
    agentId: 'agt_hardware-engineer',
    primary: 'luna',
  })
  assert.equal(again.ok, true)
  assert.equal(again.result.added, false)
  assert.equal(again.result.updated, false)
})
