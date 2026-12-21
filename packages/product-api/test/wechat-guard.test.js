import assert from 'node:assert/strict'
import { test } from 'node:test'

import { normalizeWechatAppIds, verifyWechatReferer } from '../src/wechat-guard.js'

const APPID_OK = 'wx0123456789abcdef'
const APPID_OTHER = 'wxfedcba9876543210'

test('wechat-guard normalizes AppIDs and strictly validates WeChat Referer', () => {
  const ids = normalizeWechatAppIds(` ${APPID_OK.toUpperCase()}, bad, ${APPID_OK} `)
  assert.deepEqual(ids, [APPID_OK])
  const allow = new Set(ids)

  assert.equal(verifyWechatReferer({ referer: `https://servicewechat.com/${APPID_OK}/0/page-frame.html` }, allow), true)
  assert.equal(verifyWechatReferer({ referer: `https://servicewechat.com/${APPID_OK}/devtools/page-frame.html` }, allow), true)
  assert.equal(verifyWechatReferer({ referer: `https://servicewechat.com/${APPID_OK}/15/page-frame.html` }, allow), true)
  assert.equal(verifyWechatReferer({ referer: `https://servicewechat.com/${APPID_OTHER}/0/page-frame.html` }, allow), false)
  assert.equal(verifyWechatReferer({ referer: `https://servicewechat.com/${APPID_OK}/0/page-frame.html`, origin: 'https://evil.test' }, allow), false)
  assert.equal(verifyWechatReferer({ referer: `https://servicewechat.com/${APPID_OK}/0/page-frame.html`, 'sec-fetch-site': 'same-origin' }, allow), false)
  assert.equal(verifyWechatReferer({ referer: `https://servicewechat.com/${APPID_OK}/0/page-frame.html?a=1` }, allow), false)
})
