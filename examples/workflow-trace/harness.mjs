import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createPrivate } from '../../packages/production-runtime/src/workflow/trace-source/storage.js'
import { check, hashBytes } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { coreRoot, launch, deadline, connected } from './lab.mjs'

function sandbox(paths, allowed) {
  const node = JSON.stringify(realpathSync(process.execPath))
  const readable = paths.map(p => '(subpath ' + JSON.stringify(p) + ')').join(' ')
  const writable = allowed.map(p => '(subpath ' + JSON.stringify(p) + ')').join(' ')
  return [
    '(version 1) (allow default)',
    '(deny network*)',
    '(deny process-exec) (allow process-exec (literal ' + node + '))',
    '(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp")' +
      ' (subpath "/private/var/folders") (subpath "/private/var/root"))',
    '(allow file-read-data ' + readable + ' ' + writable + ')',
    '(deny file-write*) (allow file-write* ' + writable + ' (literal "/dev/null"))',
  ].join(' ')
}

export function readerContext({ context }, { state: { clients } }) {
  const { reader, source } = clients
  return { ...context, actorPrincipalId: reader.principalId, clientId: reader.clientId,
    sourceClientId: source.clientId, agentId: reader.agentId, view: 'FULL' }
}

export async function startHarness({ lab, cwd, identity, model, core, domainId, broker, profile }) {
  const root = core.journal.root()
  const { clients } = identity.state
  const sandboxRoot = createPrivate(join(lab.dir, 'harness'))
  const store = join(sandboxRoot, 'capture')
  const agents = identity.assignees.map(name => {
    const { agentId, principalId } = clients[name]
    return { agentId, principalId, cwd: createPrivate(join(sandboxRoot, 'workspace-' + name)),
      home: join(sandboxRoot, 'agent-' + name) }
  })
  const { connectHarness, measureBuild } = await import(pathToFileURL(join(cwd, 'scripts/workflow-trace/client.mjs')))
  const { modelCaFile, baseURL } = model.credentials
  const port = new URL(baseURL).port
  check(Number(port) > 1024)
  const policy = sandbox([cwd, coreRoot, modelCaFile, sandboxRoot], [store, ...agents.map(a => a.home)]) +
    ' (allow network-outbound (remote ip "localhost:' + port + '"))'
  const buildDigest = measureBuild(coreRoot)
  core.authority.build(buildDigest)
  const { child, alive, result } = launch(lab, {
    cwd, executable: '/usr/bin/sandbox-exec',
    args: ['-p', policy, process.execPath, join(cwd, 'scripts/workflow-trace/owner.mjs')],
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    env: { HOME: lab.environment.HOME },
  })
  const available = connected(alive,{duplex:[child.stdio[3]]})
  const client = connectHarness({ child, broker })
  let closed = false
  const close = async () => {
    if (closed) return
    if (alive()) await deadline(client.close())
    const code = await deadline(result, 10_000)
    check(code === 0 && !alive(), 'HARNESS_STOP')
    closed = true
    return code
  }
  lab.add(close)
  const until = core.authority.requireStart()
  const start = await deadline(client.start({
    ...(profile ? {profile:profile === 'AuthorReturn' ? 'author-return' : 'author-review'} :
      agents.length === 5 ? {profile:'podcast-five'} : {}),
    ...(model.build.retryDelayMs ? {continuation:'WEC1-004'} : {}),
    root, domainId, coreRoot, buildDigest, store, agents, ...model.credentials, coreKeys: core.coreKeys,
    context: readerContext(lab, identity), policyVersion: 'wti1-harness-v1', expiresAt: String(until),
  }))
  check(start.buildDigest === buildDigest)
  core.authority.attach({available,buildDigest:start.buildDigest})
  return { ...start, client, agents, alive, available, pid: child.pid, close,
    build: { buildDigest, sandbox: hashBytes(Buffer.from(policy)) },
    checkBuild: () => available() && !closed && buildDigest === measureBuild(coreRoot) }
}

export function instruction(transition,defer = false,continuation = false) {
  if (defer) return 'Do not call tools on this turn. Reply with exactly WAIT and stop.'
  if (continuation) {
    // Separate nested JSON delimiters in the example. Preserve the entire original object.
    const {submissionPayload,...rest} = transition
    return [
      'Call workflow_execute exactly once and finish. Arguments:',
      JSON.stringify({operation:'transition',submissionPayload,...rest}),
      'No extra parameters. No explanation. When the tool has already returned, say OK.',
    ].join('\n')
  }
  const args = { operation: 'transition', ...transition }
  return [
    'New task. Call workflow_execute exactly once now with these arguments:',
    JSON.stringify(args),
    'No extra parameters. No explanation. After this specific call returns, reply OK.',
  ].join('\n')
}
