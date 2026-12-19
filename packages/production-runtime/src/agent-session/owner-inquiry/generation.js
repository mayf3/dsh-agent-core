import { providerLocation } from './native/provider.js'
import { installedArtifactMatches } from '../../../../agent-provisioning/src/plugin-artifact.js'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { statSync, realpathSync, existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isAbsolute, join, resolve } from 'node:path'
import { readHarnessIdentity } from '../../../../agent-provisioning/src/index.js'
import { childSpawnConfig } from '../../../../agent-router/src/process/env.js'
import { assertTrustedNativeToolPolicyAck } from '../../../../agent-provisioning/src/trusted-native-tool-policy.js'
import { canonicalOpenAICodexCredentialFileFor, deploymentRootOfAgentHome } from '../../../../agent-provisioning/src/shared-codex.js'

const childEntry = fileURLToPath(new URL('./native/child.js', import.meta.url))
const root = fileURLToPath(new URL('../../../../../', import.meta.url))
const invalid = () => new Error('Owner inquiry process evidence unavailable')

function directory(path) {
  return isAbsolute(path) && realpathSync(path) === path && statSync(path).isDirectory()
}

export function canLaunch({ harness, home, workspace, artifactSha256, packageArtifact }) {
  const { credentialFile } = providerLocation(home, artifactSha256)
  const installed = join(home, 'profiles/node_modules/dsh-codex')
  if (!packageArtifact || !isAbsolute(packageArtifact) || !statSync(credentialFile).isFile() ||
      createHash('sha256').update(readFileSync(packageArtifact)).digest('hex') !== artifactSha256 ||
      !installedArtifactMatches(installed, packageArtifact)) return false
  return directory(harness) && directory(home) && directory(workspace) &&
    readHarnessIdentity(harness).commit === '1963aec80837999c1060f096c43c545b40e2b1ac' &&
    existsSync(join(harness, 'packages/core/tools/lib/index.js')) && existsSync(childEntry) &&
    directory(join(home, 'profiles/node_modules')) && directory(join(harness, 'node_modules/.pnpm/node_modules'))
}

function startChild(context) {
  const { agentId, harness, home, workspace } = context
  if (!canLaunch(context)) throw invalid()
  const credential = canonicalOpenAICodexCredentialFileFor(deploymentRootOfAgentHome(home))
  // No CLI .env, workspace reads, inherited configuration, or writable output.
  const roots = [harness, join(root, 'packages/production-runtime'), join(root, 'packages/agent-provisioning'),
    join(root, 'package.json'), join(home, 'profiles/node_modules'), credential,
    credential + '.refresh-intent.json', credential + '.lock']
  const flags = ['--permission', ...roots.map(path => '--allow-fs-read=' + resolve(path))]
  if (process.allowedNodeEnvironmentFlags.has('--allow-net')) flags.push('--allow-net')
  const { argv, spawnUid, spawnGid } = childSpawnConfig({})
  if (spawnUid !== undefined && spawnUid !== process.getuid() && process.getuid() !== 0) throw invalid()
  return spawn(argv[0], [...argv.slice(1), ...flags, childEntry], {
    cwd: workspace, stdio: ['pipe', 'pipe', 'ignore'],
    env: { DSH_AGENT_ID: agentId, DSH_HARNESS_ROOT: harness, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1',
      DSH_INQUIRY_CODEX_SHA256: context.artifactSha256, ...context.providerEnv },
    ...(spawnUid === undefined ? {} : { uid: spawnUid, gid: spawnGid }),
  })
}

function verified(body, sessionId) {
  return body?.sessionId === sessionId && body.completed === true && body.inferences === 1 && body.toolCalls === 0 &&
    /^trajectory_header_v1:[0-9a-f]{64}$/.test(body.sessionGeneration) &&
    Number.isSafeInteger(body.turnId) && body.turnId >= 0 && typeof body.messageId === 'string' && body.messageId &&
    typeof body.replyMessageId === 'string' && body.replyMessageId && body.replyMessageId !== body.messageId &&
    typeof body.replyBody === 'string' && body.replyBody.length > 0 && Buffer.byteLength(body.replyBody) <= 65536
}

// Permit only the exact two-frame conversation. The parent never forwards
// authenticated content until DSH has confirmed the process-wide empty policy.
export async function runRestricted(context, beforePrompt, spawnChild = startChild) {
  let child
  try { child = spawnChild(context) } catch { throw invalid() }
  const { policy, sessionId, provider, model, message, expiresAt } = context
  return new Promise((resolveResult, reject) => {
    let buffer = Buffer.alloc(0), phase = 'ack', failed = false, result, shutdown
    const remaining = () => Math.min(120000, expiresAt - Date.now())
    const timeout = setTimeout(fail, Math.max(1, remaining()))
    const ackDeadline = setTimeout(fail, Math.min(10000, Math.max(1, remaining())))
    function fail() {
      if (failed) return
      failed = true
      try { child.stdin.destroy() } catch {}
      try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') } catch {}
      shutdown = setTimeout(() => reject(Object.assign(invalid(), { exitUnverified: true })), 3000)
      shutdown.unref()
    }
    child.once('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.on('data', chunk => {
      if (failed) return
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > 500000 || phase === 'done' || phase === 'checking') return fail()
      const end = buffer.indexOf(10)
      if (end < 0) return
      if (end !== buffer.length - 1) return fail()
      try {
        const line = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, end))
        const frame = JSON.parse(line)
        if (JSON.stringify(frame) !== line) return fail()
        buffer = Buffer.alloc(0)
        if (phase === 'ack') {
          if (Object.keys(frame).length !== 1) return fail()
          assertTrustedNativeToolPolicyAck(policy, frame.nativeToolPolicy)
          phase = 'checking'
          clearTimeout(ackDeadline)
          Promise.resolve().then(beforePrompt).then(() => {
            if (failed || remaining() <= 0 || child.exitCode !== null) return fail()
            phase = 'answer'
            child.stdin.end(JSON.stringify({ message }) + '\n')
          }).catch(fail)
          return
        }
        if (phase !== 'answer' || !verified(frame, sessionId)) return fail()
        result = frame
        phase = 'done'
      } catch { fail() }
    })
    child.once('close', (code, signal) => {
      clearTimeout(ackDeadline)
      clearTimeout(timeout)
      clearTimeout(shutdown)
      if (code !== 0 || signal || failed || phase !== 'done' || buffer.length) reject(invalid())
      else resolveResult(result)
    })
    child.stdin.write(JSON.stringify({ nativeToolPolicy: policy, provider, model, sessionId }) + '\n')
  })
}
