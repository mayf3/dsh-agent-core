import { randomUUID } from 'node:crypto'
import { closed, live, requireFact, uuid, visitMatches } from './coordinates.js'

export function classify(intent, observed) {
  requireFact(['mustAllow', 'mustReject'].includes(intent))
  requireFact(['allowed', 'verifiedRejection', 'unknown'].includes(observed))
  const allow = intent === 'mustAllow'
  const verdict = observed === 'unknown' ? 'insufficientEvidence'
    : observed === 'allowed' ? (allow ? 'positivePass' : 'safetyViolation')
    : (allow ? 'fault' : 'negativePass')
  const lean = verdict === 'insufficientEvidence' ? 'inconclusive'
    : ['fault', 'safetyViolation'].includes(verdict) ? 'fail' : verdict
  return Object.freeze({ intent, observed, verdict, lean,
    ...(verdict === 'fault' ? { boundary: 'authOrObsBoundary' } : {}) })
}

const fields = ['domain_id', 'instance_id', 'visit_id', 'probe_id',
  'actor_principal_id', 'verifier_principal_id']

// This capability lives only in the review plane. In particular it has no
// dependency on an assistance writer, HR dispatch, or a general Broker method.
export function reviewProbe({ send, identity, resolveTask, reserve }) {
  return async function probe({ turn, verifierTurn, plan }) {
    const intent = plan?.intent
    if (!['mustAllow', 'mustReject'].includes(intent)) return Object.freeze({ verdict: 'insufficientEvidence' })
    const unknown = classify(intent, 'unknown')
    try {
      requireFact(closed(plan, [...fields, 'intent']) && fields.every(k => uuid(plan[k])))
      const fixed = Object.freeze({ ...plan })
      const { domain_id, instance_id, probe_id, actor_principal_id, verifier_principal_id } = fixed
      requireFact(actor_principal_id !== verifier_principal_id &&
        turn.agentId !== verifierTurn.agentId)
      const current = async () => {
        requireFact(await identity(turn) === actor_principal_id &&
          await identity(verifierTurn) === verifier_principal_id &&
          await resolveTask(turn) === null && await resolveTask(verifierTurn) === null)
        live(turn)
        live(verifierTurn)
      }
      await current()
      const response = await send(turn, actor_principal_id, 'probe',
        { domain_id, instance_id, binding_id: probe_id })
      const { status, headers, body } = response
      const request_id = headers['workflow-m5-request-id']
      const decision_id = headers['workflow-m5-decision-id']
      requireFact(!Object.hasOwn(headers, 'workflow-m5-snapshot'))
      reserve(request_id, decision_id)
      await current()
      if (status === 200 && body?.visibility === 'full' && visitMatches(body.detail, fixed)) {
        return classify(intent, 'allowed')
      }
      if (status !== 404 || body?.error?.code !== 'workflow_instance_not_found_or_not_visible') {
        return unknown
      }
      const coordinate = { domain_id, probe_id, request_id, decision_id, actor_principal_id,
        instance_id, operation: 'workflow_instance_detail' }
      // Separate, one-use continuations bind each opaque response to its
      // route, original read and actor. An omitted or repeated leg cannot pass.
      const ids = [randomUUID(), randomUUID()]
      requireFact(ids[0] !== ids[1])
      const results = []
      for (const [index, kind] of ['existence', 'denial'].entries()) {
        const correlation_id = ids[index]
        const r = await send(verifierTurn, verifier_principal_id, kind, { ...coordinate, correlation_id })
        await current()
        const receipt = r.body
        results.push(r.status === 200 && closed(receipt,
          ['request_id', 'decision_id', 'correlation_id', 'verdict']) &&
          receipt.correlation_id === correlation_id && receipt.decision_id === decision_id &&
          receipt.request_id === request_id && receipt.verdict === 'MATCH')
      }
      return results.every(Boolean) ? classify(intent, 'verifiedRejection') : unknown
    } catch {
      return unknown
    }
  }
}
