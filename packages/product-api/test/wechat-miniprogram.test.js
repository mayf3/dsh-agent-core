/**
 * Unit tests for WeChat Mini Program multi-surface & Referer allowlist support
 * in @agent-core/product-api (in-process, no sockets required).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  apply as applyProductApi,
  normalizeWechatAppIds,
  verifyWechatReferer,
} from '../src/index.js'

const APPID_OK = 'wx0123456789abcdef'
const APPID_OTHER = 'wxfedcba9876543210'
const REFERER_TRIAL = `https://servicewechat.com/${APPID_OK}/0/page-frame.html`
const REFERER_DEVTOOLS = `https://servicewechat.com/${APPID_OK}/devtools/page-frame.html`
const REFERER_OTHER = `https://servicewechat.com/${APPID_OTHER}/0/page-frame.html`

function fakeCtx(services) {
  const provided = new Map()
  return {
    get: (name) => services.get(name) ?? provided.get(name),
    provide: (name, value) => { provided.set(name, value) },
    effect: () => {},
  }
}

function stubRouter() {
  const bindings = new Map()
  const routed = []
  return {
    routed,
    channelConversationId: (channel, externalId) => `${channel}:${externalId}`,
    getBinding: (ccId) => {
      const row = bindings.get(ccId)
      return row === undefined ? undefined : { ...row }
    },
    switchAgent: async (ccId, targetAgentId) => {
      const row = { channelConversationId: ccId, activeAgentId: targetAgentId, activeSessionId: 'main' }
      bindings.set(ccId, row)
      return { ...row }
    },
    route: async (ingress) => {
      routed.push(ingress)
      const ccId = `${ingress.channel}:${ingress.conversationId}`
      const binding = bindings.get(ccId)
      return {
        reply: `ok:${ingress.channel}:${ingress.text}`,
        agentId: binding?.activeAgentId ?? 'agt_stub',
        sessionId: binding?.activeSessionId ?? 'main',
        status: 'completed',
      }
    },
  }
}

test('normalizeWechatAppIds & verifyWechatReferer enforce strict allowlist', () => {
  const ids = normalizeWechatAppIds(` ${APPID_OK.toUpperCase()}, bad, ${APPID_OK} `)
  assert.deepEqual(ids, [APPID_OK])
  const allowSet = new Set(ids)

  assert.equal(verifyWechatReferer({ referer: REFERER_TRIAL }, allowSet), true)
  assert.equal(verifyWechatReferer({ referer: REFERER_DEVTOOLS }, allowSet), true)
  assert.equal(verifyWechatReferer({ referer: REFERER_OTHER }, allowSet), false)
  assert.equal(verifyWechatReferer({ referer: REFERER_TRIAL, origin: 'https://evil.test' }, allowSet), false)
  assert.equal(verifyWechatReferer({ referer: REFERER_TRIAL, 'sec-fetch-site': 'cross-site' }, allowSet), false)
  assert.equal(verifyWechatReferer({ referer: `${REFERER_TRIAL}?x=1` }, allowSet), false)
})

test('product-api isolates wechat_miniprogram surface and enforces wechatAppIds guard', async () => {
  const router = stubRouter()
  const ctx = fakeCtx(new Map([
    ['agentRouter', router],
    ['agentDefinition', { listAgents: () => [{ id: 'agt_a', name: 'Agent A' }] }],
  ]))
  const api = applyProductApi(ctx, {
    enabled: false,
    channel: 'mobile',
    allowedChannels: ['mobile', 'wechat_miniprogram'],
    wechatAppIds: [APPID_OK],
  })

  // Mobile surface still works without WeChat Referer
  await api.switchAgent({ surfaceId: 's1', targetAgentId: 'agt_a' }, {})
  const mobileMsg = await api.sendMessage({ surfaceId: 's1', text: 'hi-mobile' }, {})
  assert.equal(mobileMsg.reply, 'ok:mobile:hi-mobile')
  assert.equal(router.routed[0].sender.openId, 'mobile:s1')

  // WeChat Mini Program surface requires allowlisted Referer
  await assert.rejects(
    () => api.switchAgent({ surfaceId: 's1', surfaceType: 'wechat_miniprogram', targetAgentId: 'agt_a' }, { referer: REFERER_OTHER }),
    (err) => err.code === 'FORBIDDEN_CLIENT'
  )

  // Allowlisted WeChat Mini Program surface succeeds & stays isolated from mobile:s1
  const binding = await api.switchAgent(
    { surfaceId: 's1', surfaceType: 'wechat_miniprogram', targetAgentId: 'agt_a' },
    { referer: REFERER_TRIAL }
  )
  assert.equal(binding.channelConversationId, 'wechat_miniprogram:s1')

  const wxMsg = await api.sendMessage(
    { surfaceId: 's1', surfaceType: 'wechat_miniprogram', text: 'hi-wx' },
    { referer: REFERER_TRIAL }
  )
  assert.equal(wxMsg.reply, 'ok:wechat_miniprogram:hi-wx')
  assert.equal(router.routed[1].sender.openId, 'wechat_miniprogram:s1')

  // Unsupported surfaceType rejected with VALIDATION_ERROR
  await assert.rejects(
    () => api.sendMessage({ surfaceId: 's1', surfaceType: 'unknown_channel', text: 'x' }, {}),
    (err) => err.code === 'VALIDATION_ERROR'
  )
})
