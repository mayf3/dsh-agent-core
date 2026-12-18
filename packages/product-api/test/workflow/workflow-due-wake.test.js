// WPB R2-A port 回归：/internal/workflow/due-wake 五态（loopback+digest+空载荷）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { handleWorkflowDueWakeRequest, WORKFLOW_DUE_WAKE_PATH } from '../../src/workflow-execution-routes.js'

const BEARER = 'A'.repeat(48)
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const url = new URL(`http://127.0.0.1:8790${WORKFLOW_DUE_WAKE_PATH}`)
const req = (overrides = {}) => ({
  method: 'POST',
  socket: { remoteAddress: '127.0.0.1' },
  headers: { authorization: `Bearer ${BEARER}` },
  url: WORKFLOW_DUE_WAKE_PATH,
  ...overrides,
})

test('due-wake 202：loopback + digest 匹配 + 空载荷 → accepted', () => {
  let calls = 0
  const result = handleWorkflowDueWakeRequest({
    req: req(),
    url,
    access: { wakeDue: () => { calls += 1; return { ok: true } } },
    wakeTokenSha256: sha256(BEARER),
  })
  assert.equal(result.status, 202)
  assert.deepEqual(result.body, { accepted: true })
  assert.equal(calls, 1)
})

test('due-wake 404：wakeDue 未装配（诚实禁用）', () => {
  assert.throws(() => handleWorkflowDueWakeRequest({ req: req(), url, access: {}, wakeTokenSha256: sha256(BEARER) }), (error) => error.status === 404)
})

test('due-wake 401：bearer 摘要不匹配', () => {
  assert.throws(() => handleWorkflowDueWakeRequest({
    req: req(), url,
    access: { wakeDue: () => ({ ok: true }) },
    wakeTokenSha256: sha256('B'.repeat(48)),
  }), (error) => error.status === 401)
})

test('due-wake 403：非 loopback 对端', () => {
  assert.throws(() => handleWorkflowDueWakeRequest({
    req: req({ socket: { remoteAddress: '10.0.0.7' } }), url,
    access: { wakeDue: () => ({ ok: true }) },
    wakeTokenSha256: sha256(BEARER),
  }), (error) => error.status === 403)
})

test('due-wake 400/503：非空载荷拒绝；wakeDue 不可用 → 503', () => {
  assert.throws(() => handleWorkflowDueWakeRequest({
    req: req({ headers: { authorization: `Bearer ${BEARER}`, 'content-length': '12' } }), url,
    access: { wakeDue: () => ({ ok: true }) },
    wakeTokenSha256: sha256(BEARER),
  }), (error) => error.status === 400)
  assert.throws(() => handleWorkflowDueWakeRequest({
    req: req(), url,
    access: { wakeDue: () => ({ ok: false, code: 'not_ready' }) },
    wakeTokenSha256: sha256(BEARER),
  }), (error) => error.status === 503)
})
