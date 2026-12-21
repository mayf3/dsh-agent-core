/**
 * @agent-core/product-api — 零依赖微信小程序通用客户端 SDK
 *
 * 适用于所有挂载了 Agent Core Product API 的产品，可直接复制到任意微信小程序的 utils/ 目录使用。
 * - 自动生成并持久化 surfaceId（绑定键 `wechat_miniprogram:<surfaceId>`）
 * - 支持多 Agent 列表、切换 Agent、发消息，并原样透传 outcome_unknown 核对句柄
 * - 依赖微信自动携带的 `Referer: https://servicewechat.com/<appid>/...` 与后端 `wechatAppIds` 白名单配合
 */

const SURFACE_ID_KEY = 'agent_core_mp_surface_id_v1'

function getOrCreateSurfaceId(storageKey = SURFACE_ID_KEY) {
  try {
    const existing = wx.getStorageSync(storageKey)
    if (typeof existing === 'string' && existing.trim()) return existing.trim()
  } catch (_) {}
  const id = `wxmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  try {
    wx.setStorageSync(storageKey, id)
  } catch (_) {}
  return id
}

class AgentCoreMiniProgramClient {
  constructor({ baseUrl, surfaceId, surfaceType = 'wechat_miniprogram', headers = {}, timeout = 60000 } = {}) {
    if (!baseUrl) throw new Error('AgentCoreMiniProgramClient: baseUrl is required')
    this.baseUrl = String(baseUrl).trim().replace(/\/+$/, '')
    this.surfaceId = surfaceId || getOrCreateSurfaceId()
    this.surfaceType = surfaceType
    this.extraHeaders = headers
    this.timeout = timeout
  }

  _request(method, path, data) {
    const header = Object.assign({ Accept: 'application/json' }, this.extraHeaders)
    if (data !== undefined) header['Content-Type'] = 'application/json'
    return new Promise((resolve, reject) => {
      wx.request({
        url: `${this.baseUrl}${path}`,
        method,
        header,
        data,
        timeout: this.timeout,
        success: (res) => {
          const status = res.statusCode || 0
          const body = res.data
          if (status >= 200 && status < 300) {
            resolve(body)
            return
          }
          const err = new Error(
            (body && body.error && body.error.message) || `Agent Core HTTP ${status}`
          )
          err.statusCode = status
          err.code = (body && body.error && body.error.code) || 'HTTP_ERROR'
          if (body && body.status === 'outcome_unknown') {
            err.outcomeUnknown = true
            err.reconciliationHandle = body.reconciliationHandle
            err.deadlineAtWallMs = body.deadlineAtWallMs
            err.evidence = body.evidence
          }
          reject(err)
        },
        fail: (e) => {
          const err = new Error((e && e.errMsg) || '网络请求失败')
          err.code = 'NETWORK_ERROR'
          reject(err)
        },
      })
    })
  }

  health() {
    return this._request('GET', '/health')
  }

  listAgents() {
    return this._request('GET', '/v1/agents')
  }

  getBinding() {
    const qs = `surfaceId=${encodeURIComponent(this.surfaceId)}&surfaceType=${encodeURIComponent(this.surfaceType)}`
    return this._request('GET', `/v1/binding?${qs}`)
  }

  switchAgent(targetAgentId) {
    return this._request('POST', '/v1/switch-agent', {
      surfaceId: this.surfaceId,
      surfaceType: this.surfaceType,
      targetAgentId,
    })
  }

  sendMessage(text) {
    return this._request('POST', '/v1/message', {
      surfaceId: this.surfaceId,
      surfaceType: this.surfaceType,
      text,
    })
  }
}

module.exports = {
  AgentCoreMiniProgramClient,
  getOrCreateSurfaceId,
}
