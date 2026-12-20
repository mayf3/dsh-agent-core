import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runProductionRuntime } from '../src/entry.js'

async function invokeEntry(t, root, extraArgs = []) {
  const proc = Object.assign(new EventEmitter(), {
    pid: process.pid,
    getuid: () => process.getuid(),
    getgid: () => process.getgid(),
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    exit: () => {},
  })
  let captured
  const readProcessInstance = () => ({
    pid: process.pid, uid: process.getuid(), gid: process.getgid(),
    started: new Date().toISOString(), program: process.execPath,
  })
  await runProductionRuntime(['--root', root, ...extraArgs], proc, {
    readProcessInstance,
    compose: async options => {
      captured = options
      return {
        definition: { getDefaultAgent: () => ({ id: 'agt_fixture' }) },
        agentProfile: 'fixture',
        notificationIngress: { address: () => ({ port: 1 }) },
        writeEvidence: () => {},
        start: async () => {},
        stop: async () => {},
      }
    },
  })
  proc.emit('SIGTERM')
  await new Promise(resolve => setImmediate(resolve))
  t.after(() => proc.removeAllListeners())
  return captured
}

test('entry omits productApi.conversation when no config file or flag is present', async t => {
  const root = mkdtempSync(join(tmpdir(), 'conv-entry-off-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const options = await invokeEntry(t, root)
  assert.equal(options.productApi, undefined)
})

test('entry wires <root>/config/native-conversation.json automatically when present', async t => {
  const root = mkdtempSync(join(tmpdir(), 'conv-entry-default-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'), { mode: 0o700 })
  const cfgPath = join(root, 'config', 'native-conversation.json')
  writeFileSync(cfgPath, '{}', { mode: 0o600 })
  const options = await invokeEntry(t, root)
  assert.deepEqual(options.productApi, {
    conversation: { enabled: true, authConfigFile: cfgPath },
  })
})

test('entry honors explicit --conversation-config and rejects relative paths', async t => {
  const root = mkdtempSync(join(tmpdir(), 'conv-entry-flag-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const custom = join(root, 'custom-conversation.json')
  const options = await invokeEntry(t, root, ['--conversation-config', custom])
  assert.deepEqual(options.productApi, {
    conversation: { enabled: true, authConfigFile: custom },
  })
  await assert.rejects(
    () => invokeEntry(t, root, ['--conversation-config', 'relative.json']),
    { code: 'CONVERSATION_CONFIG_INVALID' },
  )
})
