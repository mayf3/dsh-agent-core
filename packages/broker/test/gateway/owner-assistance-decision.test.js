import test from 'node:test'
import assert from 'node:assert/strict'
import { assertValidManifest, invoke } from '../../src/mapping.js'
import { createHttpTransport, createHttpHandlers } from '../../src/transport.js'
import {
  workflowAssistanceActionManifest, workflowAssistanceReadManifest,
} from '../../src/capabilities/workflow/assistance.js'

const action = assertValidManifest(workflowAssistanceActionManifest)
const read = assertValidManifest(workflowAssistanceReadManifest)

test('Owner instructions keep a missing proof in the original inbox', () => {
  const escalate = action.operations.find(op => op.name === 'escalate_to_human')
  assert.match(escalate.description, /PERSONAL_DECISION/)
  assert.match(escalate.description, /decisionRevision and questionDraftDigest/)
  assert.match(escalate.description, /owner_inbox/)
  const review = action.operations.find(op => op.name === 'resolve_current_governance_review')
  assert.doesNotMatch(review.description, /does not support resolution, explicitly use/)
})

test('authorized transport preserves the existing decision binding, refusal and Owner read path', async () => {
  const assistanceCaseId = '11111111-1111-4111-8111-111111111111'
  const decisionRouting = {decisionRevision: 1, questionDraftDigest: 'f'.repeat(64)}
  const escalation = {message: 'Select an option', supportingPayload: { decisionRouting }}
  const requests = []
  const transport = createHttpTransport({
    credentialProvider: {getCredential: async () => ({clientId: 'test', clientSecret: 'test'})},
    authServiceOrigin: 'https://auth.invalid',
    targets: [{targetId: 'svc-workflow', audience: 'svc-workflow', allowedOrigin: 'https://service.invalid'}],
    fetchImpl: async (url, init) => {
      if (url === 'https://auth.invalid/oauth/token') {
        const scope = new URLSearchParams(init.body).get('scope')
        return Response.json({ access_token: scope, token_type: 'Bearer', expires_in: 300 })
      }
      requests.push({url, init})
      if (init.method === 'POST') return Response.json({
        error: {code: 'decision_routing_guard_failed', message: 'Guard failed'},
      }, {status: 422})
      return Response.json({items: [{assistanceCaseId, status:'OWNER_PENDING'}]})
    },
  })
  const send = (manifest, operation, args) => invoke(manifest, createHttpHandlers(manifest, transport),
    {operation,args}, {resolvePrincipal:() => undefined})
  const result = await send(action, 'escalate_to_human', {assistanceCaseId, expectedWorkflowStateVersion:2, escalation})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'decision_routing_guard_failed')
  assert.equal(result.error.status, 422)
  const inbox = await send(read, 'owner_inbox', {limit:100})
  assert.deepEqual(inbox.result.items, [{assistanceCaseId, status:'OWNER_PENDING'}])
  const root = 'https://service.invalid/internal/v1/assistance-cases/'
  assert.deepEqual(requests.map(({url}) => url), [root + assistanceCaseId + '/escalate-to-human', root + 'owner-inbox?limit=100'])
  assert.deepEqual(JSON.parse(requests[0].init.body), {expectedWorkflowStateVersion: 2, escalation})
  assert.deepEqual(requests.map(x => x.init.headers.Authorization), ['Bearer workflow.execute','Bearer workflow.read'])
})
