import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertTrustedNativeToolPolicyAck } from '../../../../../agent-provisioning/src/trusted-native-tool-policy.js'
import { framing, requireFact, route, validText, validateStart, verifyRequest, verifiedReply } from './packet.js'

// Load only the six built DSH plugins. No CLI bootstrap, profile overlays,
// persistence, memory, retries, tools, compaction, title or settings plugins.
async function compose(ctx, dependency) {
  const llm = await dependency('dsh-llm')
  const sessions = await dependency('dsh-session')
  await ctx.plugin(llm.default)
  await ctx.plugin(sessions.default)
  await ctx.plugin((await dependency('dsh-system-prompt')).default, {
    persona: framing, includeHarnessIdentity: false, includeRuntimeContext: false,
  })
  await ctx.plugin((await dependency('dsh-tools')).default, { mode: 'native' })
  await ctx.plugin((await dependency('dsh-agent')).default)
  await ctx.plugin((await dependency('dsh-agent-loop')).default, { agents: [] })
  return { llm, sessions }
}

async function singleTurn({ ctx, llm, agent, message, transport }) {
  const { session } = agent
  const user = llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: message }] })
  let streams = 0
  let toolCalls = 0
  ctx.on('agent/pre-step', ({ agent: subject, turn, step }, next) => {
    requireFact(subject === agent && turn === 1 && step === 1)
    return next()
  })
  ctx.on('tools/pre-execute', async () => {
    toolCalls++
    throw new Error('Tools disabled')
  })
  ctx.on('llm/stream', (options, next) => {
    requireFact(++streams === 1 && llm.isAgentLoopRequest(options) && Object.isFrozen(options))
    verifyRequest(session, session.id, user, options)
    transport.arm(message, session.id)
    return next()
  })
  const idle = new Promise(resolve => {
    ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') resolve()
    })
  })
  agent.followup(user)
  await idle
  requireFact(streams === 1)
  return verifiedReply(session, user, { inferences: transport.completedCount(), toolCalls })
}

// The injected functions are process composition, never part of the protocol.
// A new, unseeded native trajectory is private to the consumed reservation.
// Parent owns the durable attempt fence and persists the bounded response.
export async function prepareInquiry(input, { harnessRoot, agentId, workspace, mount, transport }) {
  validateStart(input, agentId)
  requireFact(isAbsolute(harnessRoot) && isAbsolute(workspace))
  const fromLoop = createRequire(join(harnessRoot, 'packages/core/agent-loop/package.json'))
  const dependency = name => import(pathToFileURL(fromLoop.resolve('@deepseek-ai/' + name)).href)
  const { Context } = await dependency('cordis')
  const ctx = new Context()
  try {
    const { llm, sessions } = await compose(ctx, dependency)
    const ack = ctx.tools.configureTrustedNativeToolPolicy(input.nativeToolPolicy)
    assertTrustedNativeToolPolicyAck(input.nativeToolPolicy, ack)
    await mount(ctx, llm)
    const providers = ctx.llm.listProviders()
    requireFact(providers.length === 1 && providers[0].id === route.provider)
    const info = await ctx.llm.resolveModelInfo(route.provider, route.model)
    requireFact(info.provider === route.provider && info.id === route.model)
    const { sessionId } = input
    let consumed = false
    return {
      ack,
      dispose: () => ctx.fiber.dispose(),
      async run(message) {
        requireFact(!consumed && validText(message))
        consumed = true
        const handle = await ctx.agents.create({
          sessionId: sessions.SessionId(sessionId), meta: { cwd: workspace }, agentOptions: { ...route },
        })
        try {
          const { agent } = handle
          requireFact(agent.session.id === sessionId && agent.session.events.length === 0
            && agent.session.header.cwd === workspace)
          return await singleTurn({ ctx, llm, agent, message, transport })
        } finally {
          await handle.dispose()
        }
      },
    }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}
