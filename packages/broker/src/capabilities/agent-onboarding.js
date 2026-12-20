/**
 * @agent-core/broker — Agent Onboarding capability manifest
 * (HR_AGENT_ONBOARDING_GLUE_V1).
 *
 * Pure DATA describing the local control-plane onboarding capability that
 * lets an authorized onboarding agent (gated by Auth scope
 * `agent.definition.write` on resource `agent-definition`) complete the
 * live runtime wiring for a newly created Agent without restarting Agent Core:
 *
 *   - create_feishu_group_and_bind: create a Feishu group with the shared bot
 *     (inviting the app owner by default), bootstrap the agent workspace, and
 *     persist + hot-register `feishu:<chatId>` -> `agentId` (`main`).
 *   - bind_existing_feishu_group: bootstrap workspace and bind an existing
 *     Feishu `chatId` to `agentId` (`main`).
 *   - seed_workspace_agents_md: atomically write the approved `AGENTS.md`
 *     instructions into the agent's workspace.
 *   - register_native_conversation_target: atomically register the agent's
 *     `(agent_id, principal_id, binding_id)` target into `native-conversation.json`
 *     so Personal Workbench can dispatch to the agent immediately without restart.
 */

import { withTransportErrors } from '../transport.js'

const baseErrors = [
  { code: 'invalid_arguments', description: 'Arguments did not satisfy the operation schema.' },
  { code: 'unsupported_operation', description: 'The requested operation is not supported by this capability.' },
]

export const agentOnboardingManifest = withTransportErrors({
  id: 'agent.onboarding',
  toolName: 'agent_onboarding',
  name: 'Agent Onboarding',
  description:
    'Agent Core capability `agent.onboarding`: complete runtime onboarding for a defined Agent ' +
    '(create Feishu group & bind via the shared bot, bind an existing Feishu group, seed workspace AGENTS.md, ' +
    'and register the agent in native-conversation.json for Personal Workbench). ' +
    'Authorized by the Auth grant for scope `agent.definition.write`.',
  requiredScopes: ['agent.definition.write'],
  local: { resource: 'agent-definition' },
  errors: [
    ...baseErrors,
    { code: 'access_denied', description: 'The caller credential has no grant for agent.definition.write.' },
    { code: 'agent_not_found', description: 'The referenced agent id does not exist or is disabled.' },
    { code: 'feishu_unavailable', description: 'The Feishu channel is not mounted or cannot create chats.' },
    { code: 'binding_not_found', description: 'No Feishu binding exists for the agent yet.' },
    { code: 'config_unavailable', description: 'The target runtime config file is not configured or invalid.' },
    { code: 'already_exists', description: 'Target resource already exists and overwrite was not requested.' },
    { code: 'validation_error', description: 'The requested mutation violates onboarding invariants.' },
  ],
  operations: [
    {
      name: 'create_feishu_group_and_bind',
      description:
        'Idempotently create a Feishu group using the shared bot, bootstrap the agent workspace, ' +
        'and bind feishu:<chatId> -> agentId (main) in memory and on disk.',
      arguments: {
        properties: {
          agentId: { type: 'string', description: 'Target agent agt_* id (must exist and be enabled).' },
          groupName: { type: 'string', description: 'Display name of the Feishu group to create.' },
          description: { type: 'string', description: 'Optional Feishu group description.' },
          inviteUserIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional Feishu user IDs to invite; defaults to the Feishu app owner.',
          },
          userIdType: {
            type: 'string',
            enum: ['open_id', 'user_id', 'union_id'],
            description: 'ID convention for inviteUserIds (default open_id).',
          },
        },
        required: ['agentId', 'groupName'],
      },
      result: { type: 'json' },
      errors: ['invalid_arguments', 'agent_not_found', 'feishu_unavailable', 'validation_error'],
    },
    {
      name: 'bind_existing_feishu_group',
      description:
        'Bootstrap the agent workspace and bind an existing Feishu chatId to agentId (main) in memory and on disk.',
      arguments: {
        properties: {
          agentId: { type: 'string', description: 'Target agent agt_* id (must exist and be enabled).' },
          chatId: { type: 'string', description: 'Existing Feishu group chat_id (e.g. oc_...).' },
        },
        required: ['agentId', 'chatId'],
      },
      result: { type: 'json' },
      errors: ['invalid_arguments', 'agent_not_found', 'validation_error'],
    },
    {
      name: 'seed_workspace_agents_md',
      description:
        'Ensure the agent workspace exists and atomically write AGENTS.md with the approved persona/JD instructions.',
      arguments: {
        properties: {
          agentId: { type: 'string', description: 'Target agent agt_* id (must exist and be enabled).' },
          content: { type: 'string', description: 'Markdown content to write into AGENTS.md.' },
          overwrite: { type: 'boolean', description: 'Overwrite an existing custom AGENTS.md (default false).' },
        },
        required: ['agentId', 'content'],
      },
      result: { type: 'json' },
      errors: ['invalid_arguments', 'agent_not_found', 'already_exists', 'validation_error'],
    },
    {
      name: 'register_model_route',
      description:
        'Idempotently register the agent\'s model route override (default primary: "luna") in agent-model-overrides.json ' +
        'and hot-publish routingConfig so the agent can start immediately without restart.',
      arguments: {
        properties: {
          agentId: { type: 'string', description: 'Target agent agt_* id (must exist and be enabled).' },
          primary: { type: 'string', description: 'Primary route key from routeCatalog (default "luna").' },
          fallbacks: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional fallback route keys from routeCatalog (default []).',
          },
        },
        required: ['agentId'],
      },
      result: { type: 'json' },
      errors: ['invalid_arguments', 'agent_not_found', 'config_unavailable', 'validation_error'],
    },
    {
      name: 'register_native_conversation_target',
      description:
        'Idempotently register the agent into native-conversation.json so Personal Workbench can dispatch to it without restart.',
      arguments: {
        properties: {
          agentId: { type: 'string', description: 'Target agent agt_* id (must exist and be enabled).' },
          principalId: { type: 'string', description: 'Auth principal_id UUID of the agent.' },
          bindingId: { type: 'string', description: 'Optional feishu:<chatId> binding id (auto-resolved from Router bindings if omitted).' },
          domainId: { type: 'string', description: 'Optional domain_id (default personal-workbench).' },
          clientId: { type: 'string', description: 'Optional native-conversation clientId (defaults to the first configured client).' },
        },
        required: ['agentId', 'principalId'],
      },
      result: { type: 'json' },
      errors: ['invalid_arguments', 'agent_not_found', 'binding_not_found', 'config_unavailable', 'validation_error'],
    },
  ],
})

export const agentOnboardingManifests = [agentOnboardingManifest]
