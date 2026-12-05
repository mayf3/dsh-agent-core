/**
 * WPB-B2 阶段 2B G2 生产装配：责任链登记的真实 HTTP 客户端 seam。
 *
 * 与 owner-assistance-resume-evidence 同型：以 broker 凭据为 poller agent 取得
 * `workflow.execute` OBO 令牌（令牌不出运行时、不进模型），POST svc-workflow
 * `/internal/v1/responsibilities`。失败抛错由 engine 第四环降级为日志——
 * 发现面永不丢失、零新 prompt。
 */
import { loadCredentialFor } from '../../../broker/src/credential-store.js'
import { requestAccessToken } from '../../../broker/src/transport.js'

const TIMEOUT_MS = 5_000

export function provideWorkflowResponsibilityRegistrationAccess({ ctx, workflowOrigin, brokerCredentialsFile, brokerAuthServiceOrigin }) {
  if (typeof workflowOrigin !== 'string' || workflowOrigin === '') {
    throw new TypeError('workflow-responsibility-registration: workflowOrigin is required')
  }
  const origin = workflowOrigin.replace(/\/+$/, '')
  const access = async ({ agentId, registration }) => {
    if (typeof agentId !== 'string' || agentId === '') throw new Error('responsibility registration: agentId is required')
    const credential = loadCredentialFor(brokerCredentialsFile, agentId)
    if (credential === undefined) {
      throw Object.assign(new Error('no credential bound'), { code: 'credential_unavailable' })
    }
    const tokenResult = await requestAccessToken({
      credential,
      authServiceOrigin: brokerAuthServiceOrigin,
      resource: 'svc-workflow',
      scope: 'workflow.execute',
    })
    const token = tokenResult?.accessToken
    if (typeof token !== 'string' || token === '') throw new Error('responsibility registration: token unavailable')
    const response = await fetch(`${origin}/internal/v1/responsibilities`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(registration),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) {
      const error = new Error(`responsibility register failed: HTTP ${response.status}`)
      error.status = response.status
      throw error
    }
    return response.json().catch(() => ({}))
  }
  ctx.provide('workflowResponsibilityRegistrationAccess', access)
  return access
}
