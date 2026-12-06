/**
 * WPBC-T7 B1（复审 round2）：composition 装配级回归。
 *
 * round-1 复审阻断项 B1 指出 broker-composition.js 使用了未定义的
 * `fsStatSync` 且未导入 `createT3OracleGuard` —— 守卫会在 try/catch 内
 * 静默失败、客户端硬锁实际 100% 未挂载。本测试直接走真实装配函数
 * `mountBrokerGateway`（prod 同款 applyBroker，不发送任何 HTTP）：
 *   1. T7_ORACLE_BIN 指向可执行 oracle → 守卫挂载日志出现；
 *   2. T7_ORACLE_BIN 缺失 → 明确告警 + gateway 仍正常构建（fail-safe）；
 *   3. T7_ORACLE_BIN 指向不存在路径 → 明确告警 + 不挂载（不误伤启动）。
 */
import { homedir } from 'node:os'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync } from 'node:fs'
import { mountBrokerGateway } from '../src/broker-composition.js'

const ORACLE_BIN = process.env.T7_TEST_ORACLE_BIN
  ?? `${homedir()}/mayf3/primitives/.lake/build/bin/certified_preflight`
const oracleReady = existsSync(ORACLE_BIN)

function mountWithCapture(env) {
  const lines = []
  const originalLog = console.log
  const originalWarn = console.warn
  console.log = (...args) => lines.push(args.join(' '))
  console.warn = (...args) => lines.push(args.join(' '))
  const saved = { bin: process.env.T7_ORACLE_BIN, k: process.env.T7_K_MAX }
  try {
    if (env.bin === undefined) delete process.env.T7_ORACLE_BIN
    else process.env.T7_ORACLE_BIN = env.bin
    if (env.kMax === undefined) delete process.env.T7_K_MAX
    else process.env.T7_K_MAX = String(env.kMax)
    const provided = {}
    const ctx = { provide: (k, v) => { provided[k] = v }, get: () => undefined }
    const result = mountBrokerGateway({
      ctx,
      credentialsFile: '/tmp/wpbc-t7-assembly-credentials.json',
      authServiceOrigin: 'http://127.0.0.1:1',
    })
    return { result, provided, lines }
  } finally {
    console.log = originalLog
    console.warn = originalWarn
    if (saved.bin === undefined) delete process.env.T7_ORACLE_BIN
    else process.env.T7_ORACLE_BIN = saved.bin
    if (saved.k === undefined) delete process.env.T7_K_MAX
    else process.env.T7_K_MAX = saved.k
  }
}

test('T7 assembly: executable oracle mounts the client-side guard through the real composition', (t) => {
  if (!oracleReady) return t.skip(`real oracle not present at ${ORACLE_BIN}`)
  const { result, provided, lines } = mountWithCapture({ bin: ORACLE_BIN, kMax: 5 })
  assert.equal(result.mode, 'gateway')
  assert.equal(typeof result.gateway.execute, 'function')
  assert.ok(provided.brokerGateway !== undefined, 'gateway provided to ctx')
  const joined = lines.join('\n')
  assert.match(joined, /\[t3-guard\] client-side T7 guard mounted/)
  assert.match(joined, /kMax=5/)
})

test('T7 assembly: missing T7_ORACLE_BIN degrades explicitly but never breaks mounting', () => {
  const { result, lines } = mountWithCapture({ bin: undefined })
  assert.equal(result.mode, 'gateway')
  assert.match(lines.join('\n'), /T7_ORACLE_BIN not configured/)
})

test('T7 assembly: missing oracle file degrades explicitly, startup stays intact', () => {
  const { result, lines } = mountWithCapture({ bin: '/tmp/wpbc-t7-no-such-oracle-bin' })
  assert.equal(result.mode, 'gateway')
  assert.match(lines.join('\n'), /T7_ORACLE_BIN missing/)
})
