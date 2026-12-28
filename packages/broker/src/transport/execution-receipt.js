import { loadCredentialFor } from '../credential-store.js'
import { exhaustionKey } from './command-key.js'
import { createTransportControl } from './control.js'
import { requestAccessToken } from './token.js'

const coordinates = ['workflowInstanceId', 'nodeVisitId', 'dispatchIntentId', 'attemptCount', 'lastAttemptId', 'reason']
const fields = [...coordinates, 'idempotencyKey', 'assistanceCaseId', 'ownerPrincipalId',
  'requestedByPrincipalId', 'workflowStateVersion', 'eventSequence']
const positive = x => Number.isSafeInteger(x) && x > 0
const uuid = x => typeof x === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(x)
const closed = (obj, names) => obj !== null && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).length === names.length && names.every(k => Object.hasOwn(obj, k))

function command(p) {
  return closed(p, coordinates) && p.reason === 'ATTEMPTS_EXHAUSTED' && positive(p.attemptCount)
    && uuid(p.workflowInstanceId) && uuid(p.nodeVisitId) && uuid(p.dispatchIntentId)
    && typeof p.lastAttemptId === 'string' && /^wfeat-[0-9a-f]{24}$/.test(p.lastAttemptId)
}

// First check the decoded closed shape, then count actual members in
// valid JSON. Duplicate (also escaped) names cannot hide in JSON.parse.
// Require integer tokens before accepting any potentially rounded number.
function decode(text, p, key) {
  const body = JSON.parse(text)
  if (!closed(body, ['evidence'])) return
  const e = body.evidence
  if (e !== null && !(closed(e, fields) && coordinates.every(k => e[k] === p[k])
    && e.idempotencyKey === key && uuid(e.assistanceCaseId)
    && uuid(e.ownerPrincipalId) && uuid(e.requestedByPrincipalId)
    && positive(e.workflowStateVersion) && e.eventSequence === e.workflowStateVersion)) return
  let members = 0
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|:|[-\d][0-9.eE+-]*/g)) {
    if (token === ':') members++
    else if (token[0] !== '"' && !/^[1-9]\d*$/.test(token)) return
  }
  if (members === 1 + (e === null ? 0 : fields.length)) return e === null ? null : Object.freeze(e)
}

// CTR-CWER-001. Private parent port. No tool registration, delegation,
// operation selection, user headers, token fallback or replay on rejection.
export function createExecutionReceiptReader({
  workflowOrigin, brokerCredentialsFile, brokerAuthServiceOrigin, fetchImpl = fetch,
}) {
  return async (poller, payload) => {
    const p = Object.freeze({ ...payload })
    if (!command(p) || typeof poller !== 'string' || !/^agt_[A-Za-z0-9_-]+$/.test(poller)) {
      return { ok: false, code: 'invalid_arguments' }
    }
    const control = createTransportControl({ deadlineMs: 5000, maxAttempts: 1,
      maxEntityBytes: 16384, maxTotalBytes: 32768 })
    try {
      const credential = loadCredentialFor(brokerCredentialsFile, poller)
      if (!credential) return { ok: false, code: 'credential_unavailable' }
      const key = exhaustionKey(credential, p)
      const { accessToken } = await requestAccessToken({ credential, authServiceOrigin: brokerAuthServiceOrigin,
        resource: 'svc-workflow', scope: 'workflow.execute', fetchImpl, control })
      const query = new URLSearchParams({ nodeVisitId: p.nodeVisitId, dispatchIntentId: p.dispatchIntentId,
        attemptCount: String(p.attemptCount), lastAttemptId: p.lastAttemptId })
      const url = workflowOrigin.replace(/\/+$/, '') + '/internal/v1/workflow-instances/' + p.workflowInstanceId
        + '/execution-escalation-receipt?' + query
      control.attempt()
      const res = await control.wait(() => fetchImpl(url, {
        method: 'GET', redirect: 'error', cache: 'no-store', signal: control.signal,
        headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json', 'Idempotency-Key': key },
      }))
      if (res.status !== 200) return { ok: false, code: 'receipt_unavailable' }
      if (res.redirected || res.headers.get('cache-control')?.trim().toLowerCase() !== 'no-store'
        || !/^application\/json(?:\s*;|$)/i.test(res.headers.get('content-type') ?? '')) {
        return { ok: false, code: 'malformed_response' }
      }
      const evidence = decode(await control.readEntity(res), p, key)
      return evidence === undefined ? { ok: false, code: 'malformed_response' } : { ok: true, evidence }
    } catch {
      // Never include the identifying URL, credential, response or raw error.
      return { ok: false, code: 'receipt_unavailable' }
    } finally {
      control.close()
    }
  }
}
