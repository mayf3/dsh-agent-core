/**
 * WPB-B2 阶段 2B G2 传输层（真实 HTTP 客户端，零 Mock）：
 * 将 CP1 12 键登记 wire 经 G1 端点写入 svc-workflow `0033` 责任表。
 *
 * 协议：POST {baseUrl}/internal/v1/responsibilities
 *       Authorization: Bearer <token>
 * 失败语义：非 2xx 抛错由调用方（engine 第四环）降级为日志保留发现面——
 * 绝不丢发现面、绝不产生新 prompt（effect_unknown 硬不变量）。
 */
export class ResponsibilityTransport {
  constructor({ baseUrl, token, fetchImpl = globalThis.fetch } = {}) {
    if (!baseUrl) throw new TypeError('responsibility transport: baseUrl required')
    this.baseUrl = baseUrl.replace(/\/$/, '')
    this.token = token
    this.fetchImpl = fetchImpl
  }

  /** CP1 登记：payload = toResponsibilityRegistration 的 12 键 snake_case wire。 */
  async register(payload) {
    const response = await this.fetchImpl(`${this.baseUrl}/internal/v1/responsibilities`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: JSON.stringify(payload),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) {
      const error = new Error(`responsibility register failed: HTTP ${response.status} ${body.code ?? ''}`)
      error.status = response.status
      error.body = body
      throw error
    }
    return body
  }

  /** CP2 认领（恰一胜 / 409 lost）。 */
  async claim(responsibilityId, { expected_epoch, actor, lease_secs = 30 }) {
    const response = await this.fetchImpl(`${this.baseUrl}/internal/v1/responsibilities/${responsibilityId}/claim`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: JSON.stringify({ expected_epoch, actor, lease_secs }),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(`responsibility claim failed: HTTP ${response.status}`)
    return body
  }

  /** CP2 ACK（旧 epoch → 409 late_ack_rejected，审计已在 svc 侧落盘）。 */
  async ack(responsibilityId, { ack_epoch, actor }) {
    const response = await this.fetchImpl(`${this.baseUrl}/internal/v1/responsibilities/${responsibilityId}/ack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: JSON.stringify({ ack_epoch, actor }),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(`responsibility ack failed: HTTP ${response.status}`)
    return body
  }

  /** 通用内部调用（E2E/运维用）。 */
  async _raw(method, path, bodyObj) {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: bodyObj === undefined ? undefined : JSON.stringify(bodyObj),
    })
    return response.json().catch(() => ({}))
  }
}
