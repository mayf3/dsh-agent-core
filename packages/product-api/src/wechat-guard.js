/**
 * Reusable WeChat Mini Program Referer & AppID allowlist guard for
 * @agent-core/product-api and any Agent Core HTTP gateway.
 */

const WECHAT_APPID_RE = /^wx[a-f0-9]{16}$/
const WECHAT_REFERER_RE =
  /^https:\/\/servicewechat\.com\/(wx[a-f0-9]{16})\/(?:devtools|[0-9]+)\/page-frame\.html$/

/**
 * Normalize and filter WeChat Mini Program AppIDs.
 * @param {string | string[] | null | undefined} raw
 * @returns {string[]}
 */
export function normalizeWechatAppIds(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,;]+/)
      : []
  const out = []
  for (const item of list) {
    const id = String(item ?? '').trim().toLowerCase()
    if (WECHAT_APPID_RE.test(id) && !out.includes(id)) out.push(id)
  }
  return out
}

/**
 * Verify that an incoming HTTP request carries an allowlisted WeChat Mini Program
 * Referer and no browser CORS/Fetch-Metadata headers.
 * @param {Record<string, string | string[] | undefined>} headers
 * @param {Set<string>} allowedAppIds
 * @returns {boolean}
 */
export function verifyWechatReferer(headers, allowedAppIds) {
  if (!allowedAppIds || allowedAppIds.size === 0) return false
  if (!headers || typeof headers !== 'object') return false
  if (headers.origin !== undefined) return false
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase().startsWith('sec-fetch-')) return false
  }
  const referer = typeof headers.referer === 'string' ? headers.referer : ''
  const match = WECHAT_REFERER_RE.exec(referer)
  return Boolean(match && allowedAppIds.has(match[1]))
}
