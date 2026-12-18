import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { invoke, validateArgumentsDetailed } from '../src/mapping.js'
import { validateManifest } from '../src/schema.js'
import { TransportBindingError, createDerivedIdempotencyKey, validateIdempotencyKeyBinding } from '../src/transport/binding.js'
import { createHttpHandlers, createHttpTransport } from '../src/transport/http.js'
import { workflowAssistanceActionManifest, workflowAssistanceReadManifest } from '../src/capabilities/workflow/assistance.js'
const CASE_ID = '11111111-1111-4111-8111-111111111111'
const CASE_ID_UPPER = CASE_ID.toUpperCase()
const HUMAN_ID = '22222222-2222-4222-8222-222222222222'
const REQUEST_ID = '33333333-3333-4333-8333-333333333333'
const DOMAIN = 'workflow_assistance_action.decision_routing.v1'
const UUID_PATTERN = '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
const DESCRIPTOR = {
  derive: 'sha256-json-array-v1', domain: DOMAIN,
  fields: [['assistanceCaseId', 'uuid'], ['expectedWorkflowStateVersion', 'integer'], ['expectedDecisionRevision', 'integer']],
}
const ARG_PROPERTIES = {
  assistanceCaseId: { type: 'string', pattern: UUID_PATTERN },
  expectedWorkflowStateVersion: { type: 'integer', minimum: 1 },
  expectedDecisionRevision: { type: 'integer', minimum: 0 },
  classification: { type: 'string', enum: ['PERSONAL_DECISION', 'TECHNICAL', 'EFFECT_UNKNOWN', 'THIRD_PARTY_WAIT', 'EXISTING_DECISION', 'UNCLASSIFIED'] },
  evidenceRefs: { type: 'array', items: { type: 'object' } },
  disposition: { type: 'json' },
  questionDraft: {
    type: 'object', nullable: true, additionalProperties: false,
    requiredWhen: { property: 'classification', equals: 'PERSONAL_DECISION' },
    allowedOnlyWhen: { property: 'classification', equals: 'PERSONAL_DECISION' },
    properties: {
      prompt: { type: 'string', nonBlank: true },
      options: {
        type: 'array', minItems: 1,
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            optionId: { type: 'string', nonBlank: true },
            label: { type: 'string', nonBlank: true },
            consequence: { type: 'string', nonBlank: true },
          },
          required: ['optionId', 'label', 'consequence'],
        },
      },
      recipientDesignationRef: { type: 'string', pattern: UUID_PATTERN },
    },
    required: ['prompt', 'options', 'recipientDesignationRef'],
  },
}
function makeManifest(options = {}) {
  const idempotencyKey = Object.hasOwn(options, 'idempotencyKey') ? options.idempotencyKey : DESCRIPTOR
  const properties = options.properties ?? ARG_PROPERTIES
  const http = {
    target: 'svc-workflow', method: 'PUT',
    path: '/internal/v1/assistance-cases/{assistanceCaseId}/decision-routing', pathParams: ['assistanceCaseId'],
    body: ['expectedWorkflowStateVersion', 'expectedDecisionRevision', 'classification', 'evidenceRefs', 'disposition', 'questionDraft'],
  }
  if (idempotencyKey !== undefined) http.idempotencyKey = idempotencyKey
  return {
    id: 'workflow_assistance_action', toolName: 'workflow_assistance_action',
    description: 'Owner follow-up broker test fixture.', requiredScopes: ['workflow.execute'],
    errors: [
      { code: 'invalid_arguments', description: 'Invalid.' }, { code: 'unsupported_operation', description: 'Unsupported.' },
      { code: 'decision_revision_conflict', description: 'Conflict.' }, { code: 'invalid_question_draft', description: 'Invalid draft.' },
      { code: 'unavailable', description: 'Unavailable.' }, { code: 'http_4xx', description: '4xx.' },
      { code: 'http_5xx', description: '5xx.' }, { code: 'binding_error', description: 'Binding.' },
    ],
    operations: [{
      name: 'decision_routing', description: 'Record a decision routing revision.',
      arguments: {
        type: 'object', additionalProperties: false, properties,
        required: ['assistanceCaseId', 'expectedWorkflowStateVersion', 'expectedDecisionRevision', 'classification', 'evidenceRefs', 'disposition'],
      },
      result: { type: 'json' },
      errors: ['invalid_arguments', 'decision_revision_conflict', 'invalid_question_draft', 'unavailable'], http,
    }],
  }
}
const VALID_ARGS = {
  assistanceCaseId: CASE_ID, expectedWorkflowStateVersion: 3, expectedDecisionRevision: 1,
  classification: 'TECHNICAL', evidenceRefs: [{ sourceType: 'ci_log', id: 'job-1' }],
  disposition: { kind: 'REPAIR', responsiblePrincipalId: HUMAN_ID },
}
const VALID_DRAFT = {
  prompt: 'Approve external publication?',
  options: [{ optionId: 'approve', label: 'Approve', consequence: 'Publish now' }],
  recipientDesignationRef: HUMAN_ID,
}
function startServer(handler) {
  const requests = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1')
      let body
      if (raw !== '') { try { body = JSON.parse(raw) } catch { body = raw } }
      const entry = { method: req.method, pathname: url.pathname, headers: req.headers, rawBody: raw, body }
      requests.push(entry)
      handler(req, res, entry)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        origin: `http://127.0.0.1:${server.address().port}`, requests,
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done) }),
      })
    })
  })
}
const sendJson = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}
async function startTokenServer() {
  let issued = 0
  return startServer((_req, res, entry) => {
    if (entry.method === 'POST' && entry.pathname === '/oauth/token') {
      issued += 1
      return sendJson(res, 200, { access_token: `tok-${issued}`, token_type: 'Bearer', expires_in: 300 })
    }
    sendJson(res, 404, { error: 'not_found' })
  })
}
function makeTransport(tokenOrigin, targetOrigin, getCredential) {
  return createHttpTransport({
    credentialProvider: { getCredential },
    targets: [{ targetId: 'svc-workflow', allowedOrigin: targetOrigin, audience: 'svc-workflow-aud' }],
    authServiceOrigin: tokenOrigin,
  })
}
test('idempotencyKey descriptor schema accepts legacy booleans and valid derivation descriptors', () => {
  for (const value of [undefined, true, false]) {
    const result = validateManifest(makeManifest({ idempotencyKey: value }))
    assert.equal(result.ok, true, `idempotencyKey=${String(value)}`)
    assert.equal(result.manifest.operations[0].http.idempotencyKey, value)
  }
  const result = validateManifest(makeManifest())
  assert.equal(result.ok, true, result.errors?.join('; '))
  assert.deepEqual(result.manifest.operations[0].http.idempotencyKey, DESCRIPTOR)
  assert.equal(validateIdempotencyKeyBinding({ idempotencyKey: DESCRIPTOR }, 'op.http', ARG_PROPERTIES), null)
})
test('idempotencyKey descriptor schema rejects malformed descriptors fail-closed', () => {
  const malformed = [
    ['non-object string', 'sha256-json-array-v1'], ['null', null], ['array', []], ['empty object', {}],
    ['missing fields', { derive: 'sha256-json-array-v1', domain: DOMAIN }],
    ['missing domain', { derive: 'sha256-json-array-v1', fields: DESCRIPTOR.fields }],
    ['missing derive', { domain: DOMAIN, fields: DESCRIPTOR.fields }], ['extra key', { ...DESCRIPTOR, extra: true }],
    ['unsupported derive', { ...DESCRIPTOR, derive: 'sha256-json-v1' }],
    ['empty domain', { ...DESCRIPTOR, domain: '' }], ['blank domain', { ...DESCRIPTOR, domain: '   ' }],
    ['non-string domain', { ...DESCRIPTOR, domain: 7 }], ['empty fields', { ...DESCRIPTOR, fields: [] }],
    ['non-array fields', { ...DESCRIPTOR, fields: 'assistanceCaseId' }],
    ['non-array field tuple', { ...DESCRIPTOR, fields: ['assistanceCaseId'] }],
    ['short field tuple', { ...DESCRIPTOR, fields: [['assistanceCaseId']] }],
    ['long field tuple', { ...DESCRIPTOR, fields: [['assistanceCaseId', 'uuid', 'extra']] }],
    ['empty argument name', { ...DESCRIPTOR, fields: [['', 'uuid']] }], ['non-string argument name', { ...DESCRIPTOR, fields: [[1, 'uuid']] }],
    ['unsupported field kind', { ...DESCRIPTOR, fields: [['assistanceCaseId', 'string']] }],
    ['duplicate argument field', { ...DESCRIPTOR, fields: [['assistanceCaseId', 'uuid'], ['assistanceCaseId', 'uuid']] }],
    ['undeclared argument field', { ...DESCRIPTOR, fields: [['missingArgument', 'uuid']] }],
    ['uuid kind on integer argument', { ...DESCRIPTOR, fields: [['expectedWorkflowStateVersion', 'uuid']] }],
    ['integer kind on string argument', { ...DESCRIPTOR, fields: [['assistanceCaseId', 'integer']] }],
  ]
  for (const [label, idempotencyKey] of malformed) {
    const result = validateManifest(makeManifest({ idempotencyKey }))
    assert.equal(result.ok, false, label)
    assert.ok(result.errors.some((error) => error.includes('idempotencyKey')), `${label}: ${result.errors.join('; ')}`)
    assert.equal(typeof validateIdempotencyKeyBinding({ idempotencyKey }, 'op.http', ARG_PROPERTIES), 'string', label)
  }
})
test('manifest schema validates requiredWhen, allowedOnlyWhen, nullable, and array item declarations', () => {
  const valid = validateManifest(makeManifest())
  assert.equal(valid.ok, true, valid.errors?.join('; '))
  const withProperty = (name, override) => {
    const properties = structuredClone(ARG_PROPERTIES)
    properties[name] = { ...properties[name], ...override }
    return validateManifest(makeManifest({ properties }))
  }
  const malformed = [
    ['nullable non-boolean', withProperty('questionDraft', { nullable: 'yes' })],
    ['requiredWhen missing equals', withProperty('questionDraft', { requiredWhen: { property: 'classification' } })],
    ['requiredWhen undeclared sibling', withProperty('questionDraft', { requiredWhen: { property: 'missing', equals: 'PERSONAL_DECISION' } })],
    ['requiredWhen non-scalar equals', withProperty('questionDraft', { requiredWhen: { property: 'classification', equals: {} } })],
    ['requiredWhen extra key', withProperty('questionDraft', { requiredWhen: { property: 'classification', equals: 'PERSONAL_DECISION', extra: true } })],
    ['allowedOnlyWhen malformed', withProperty('questionDraft', { allowedOnlyWhen: [] })],
    ['array items non-object', withProperty('questionDraft', { properties: { options: { type: 'array', items: 'bad' } } })],
    ['array item invalid type', withProperty('questionDraft', { properties: { options: { type: 'array', items: { type: 'bogus' } } } })],
    ['array minItems invalid', withProperty('questionDraft', { properties: { options: { type: 'array', minItems: -1 } } })],
    ['array minItems above maxItems', withProperty('questionDraft', { properties: { options: { type: 'array', minItems: 2, maxItems: 1 } } })],
    ['nested item property invalid type', withProperty('questionDraft', { properties: { options: { type: 'array', items: { type: 'object', properties: { label: { type: 'not-a-type' } }, required: ['label'] } } } })],
    ['nested required undeclared', withProperty('questionDraft', { properties: { prompt: { type: 'string' } }, required: ['missing'] })],
  ]
  for (const [label, result] of malformed) assert.equal(result.ok, false, label)
})
test('argument validation enforces requiredWhen, allowedOnlyWhen, nullable, and array items', () => {
  const manifest = validateManifest(makeManifest()).manifest
  const schema = manifest.operations[0].arguments
  assert.deepEqual(validateArgumentsDetailed(schema, VALID_ARGS).violations, [])
  const personal = { ...VALID_ARGS, classification: 'PERSONAL_DECISION', questionDraft: VALID_DRAFT }
  assert.deepEqual(validateArgumentsDetailed(schema, personal).violations, [])
  assert.deepEqual(validateArgumentsDetailed(schema, { ...VALID_ARGS, questionDraft: null }).violations, [])
  assert.ok(validateArgumentsDetailed(schema, { ...personal, questionDraft: undefined }).violations.includes('missing required property "questionDraft"'))
  assert.ok(validateArgumentsDetailed(schema, { ...personal, questionDraft: null }).violations.includes('missing required property "questionDraft"'))
  const forbiddenDraft = validateArgumentsDetailed(schema, { ...VALID_ARGS, questionDraft: VALID_DRAFT })
  assert.ok(forbiddenDraft.violations.some((v) => v.includes('property "questionDraft" is only allowed when "classification" is "PERSONAL_DECISION"')))
  const withDraft = (questionDraft) => validateArgumentsDetailed(schema, { ...personal, questionDraft })
  const hasViolation = (questionDraft, field, text) => withDraft(questionDraft).violations.some((v) => v.includes(field) && v.includes(text))
  assert.ok(hasViolation({ ...VALID_DRAFT, options: 'not-an-array' }, 'questionDraft.options', 'must be an array'))
  assert.ok(hasViolation({ ...VALID_DRAFT, options: [] }, 'questionDraft.options', 'at least 1 items'))
  assert.ok(hasViolation({ ...VALID_DRAFT, options: [null] }, 'questionDraft.options[0]', 'must be an object'))
  assert.ok(hasViolation({ ...VALID_DRAFT, options: [{ optionId: 'approve', label: 'Approve' }] }, 'questionDraft.options[0].consequence', 'missing required property'))
  assert.ok(hasViolation({ ...VALID_DRAFT, options: [{ ...VALID_DRAFT.options[0], label: 7 }] }, 'questionDraft.options[0].label', 'must be a string'))
  assert.ok(hasViolation({ ...VALID_DRAFT, options: [{ ...VALID_DRAFT.options[0], extra: true }] }, 'questionDraft.options[0].extra', 'unknown property'))
  assert.ok(hasViolation({ ...VALID_DRAFT, options: [{ ...VALID_DRAFT.options[0], label: '   ' }] }, 'questionDraft.options[0].label', 'non-blank'))
  const nullableSchema = {
    additionalProperties: false,
    properties: { receiptRef: { type: 'string', nullable: true }, requiredRef: { type: 'string' } }, required: ['requiredRef'],
  }
  assert.deepEqual(validateArgumentsDetailed(nullableSchema, { requiredRef: 'r' }).violations, [])
  assert.deepEqual(validateArgumentsDetailed(nullableSchema, { requiredRef: 'r', receiptRef: null }).violations, [])
  assert.ok(validateArgumentsDetailed(nullableSchema, { requiredRef: 'r', receiptRef: 7 }).violations
    .some((v) => v.includes('receiptRef') && v.includes('must be a string')))
  assert.ok(validateArgumentsDetailed(nullableSchema, { requiredRef: 'r', nullable: true }).violations
    .some((v) => v.includes('unknown property')))
  const nonNullable = { properties: { receiptRef: { type: 'string' } }, required: [] }
  assert.ok(validateArgumentsDetailed(nonNullable, { receiptRef: null }).violations
    .some((v) => v.includes('receiptRef') && v.includes('must be a string')))
})
test('createDerivedIdempotencyKey is deterministic, case-insensitive, body-independent, and client-scoped', () => {
  const credential = { clientId: 'broker-client-a' }
  const args = { ...VALID_ARGS, expectedWorkflowStateVersion: 7, expectedDecisionRevision: 2 }
  const expected = createHash('sha256').update(JSON.stringify([DOMAIN, credential.clientId, CASE_ID, 7, 2]), 'utf8').digest('hex')
  const key = createDerivedIdempotencyKey(DESCRIPTOR, credential, args)
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.equal(key, expected)
  assert.equal(createDerivedIdempotencyKey(DESCRIPTOR, credential, args), key)
  assert.equal(createDerivedIdempotencyKey(DESCRIPTOR, credential, { ...args, assistanceCaseId: CASE_ID_UPPER }), key)
  const changedBody = { ...args, classification: 'PERSONAL_DECISION', evidenceRefs: [{ sourceType: 'different', id: 'other' }], disposition: { kind: 'PERSONAL_DECISION' }, questionDraft: VALID_DRAFT }
  assert.equal(createDerivedIdempotencyKey(DESCRIPTOR, credential, changedBody), key)
  assert.notEqual(createDerivedIdempotencyKey(DESCRIPTOR, { clientId: 'broker-client-b' }, args), key)
  assert.notEqual(createDerivedIdempotencyKey({ ...DESCRIPTOR, domain: `${DOMAIN}.other` }, credential, args), key)
  assert.notEqual(createDerivedIdempotencyKey(DESCRIPTOR, credential, { ...args, expectedWorkflowStateVersion: 8 }), key)
  assert.notEqual(createDerivedIdempotencyKey(DESCRIPTOR, credential, { ...args, expectedDecisionRevision: 3 }), key)
  const reordered = { ...DESCRIPTOR, fields: [DESCRIPTOR.fields[0], DESCRIPTOR.fields[2], DESCRIPTOR.fields[1]] }
  assert.notEqual(createDerivedIdempotencyKey(reordered, credential, args), key)
})
test('createDerivedIdempotencyKey rejects invalid input without throwing outside TransportBindingError', () => {
  const credential = { clientId: 'broker-client-a' }
  const args = { ...VALID_ARGS, expectedWorkflowStateVersion: 7, expectedDecisionRevision: 2 }
  const invalid = [
    ['missing field', DESCRIPTOR, credential, { ...args, assistanceCaseId: undefined }],
    ['invalid UUID', DESCRIPTOR, credential, { ...args, assistanceCaseId: 'not-a-uuid' }],
    ['fractional integer', DESCRIPTOR, credential, { ...args, expectedDecisionRevision: 1.5 }],
    ['string integer', DESCRIPTOR, credential, { ...args, expectedDecisionRevision: '2' }],
    ['unsafe integer', DESCRIPTOR, credential, { ...args, expectedWorkflowStateVersion: Number.MAX_SAFE_INTEGER + 1 }],
    ['missing clientId', DESCRIPTOR, {}, args],
    ['empty clientId', DESCRIPTOR, { clientId: '' }, args],
    ['bad spec derive', { ...DESCRIPTOR, derive: 'other' }, credential, args],
    ['empty spec fields', { ...DESCRIPTOR, fields: [] }, credential, args],
    ['bad field kind', { ...DESCRIPTOR, fields: [['assistanceCaseId', 'string']] }, credential, args],
  ]
  for (const [label, spec, cred, input] of invalid) {
    assert.throws(() => createDerivedIdempotencyKey(spec, cred, input), (error) => error instanceof TransportBindingError, label)
  }
})
test('createHttpTransport sends the derived Idempotency-Key across body changes, retries, and client identities', async (t) => {
  const token = await startTokenServer()
  let retry401 = false
  let bizCount = 0
  const biz = await startServer((_req, res) => {
    bizCount += 1
    if (retry401 && bizCount === 1) return sendJson(res, 401, { error: 'unauthorized' })
    sendJson(res, 200, { assistanceCaseId: CASE_ID, decisionRevision: 2 })
  })
  t.after(async () => { await token.close(); await biz.close() })
  const manifest = validateManifest(makeManifest()).manifest
  let credential = { clientId: 'broker-client-a', clientSecret: 'secret-a' }
  const transport = makeTransport(token.origin, biz.origin, async () => credential)
  const args = { ...VALID_ARGS, expectedWorkflowStateVersion: 7, expectedDecisionRevision: 2 }
  const expectedKey = createDerivedIdempotencyKey(DESCRIPTOR, credential, args)
  const first = await transport.execute({ manifest, operation: 'decision_routing', args })
  assert.deepEqual(first, { assistanceCaseId: CASE_ID, decisionRevision: 2 })
  assert.equal(biz.requests[0].method, 'PUT')
  assert.equal(biz.requests[0].pathname, `/internal/v1/assistance-cases/${CASE_ID}/decision-routing`)
  assert.equal(biz.requests[0].headers['idempotency-key'], expectedKey)
  assert.deepEqual(biz.requests[0].body, {
    expectedWorkflowStateVersion: 7, expectedDecisionRevision: 2, classification: 'TECHNICAL',
    evidenceRefs: VALID_ARGS.evidenceRefs, disposition: VALID_ARGS.disposition,
  })
  const changedBody = { ...args, classification: 'PERSONAL_DECISION', evidenceRefs: [{ sourceType: 'acceptance', id: 'ac-1' }], disposition: { kind: 'PERSONAL_DECISION' }, questionDraft: VALID_DRAFT }
  await transport.execute({ manifest, operation: 'decision_routing', args: changedBody })
  assert.equal(biz.requests[1].headers['idempotency-key'], expectedKey)
  assert.notDeepEqual(biz.requests[1].body, biz.requests[0].body)
  credential = { clientId: 'broker-client-b', clientSecret: 'secret-b' }
  const otherKey = createDerivedIdempotencyKey(DESCRIPTOR, credential, args)
  assert.notEqual(otherKey, expectedKey)
  await transport.execute({ manifest, operation: 'decision_routing', args })
  assert.equal(biz.requests[2].headers['idempotency-key'], otherKey)
  retry401 = true
  bizCount = 0
  const beforeRetry = biz.requests.length
  const retried = await transport.execute({ manifest, operation: 'decision_routing', args: changedBody })
  assert.deepEqual(retried, { assistanceCaseId: CASE_ID, decisionRevision: 2 })
  assert.equal(biz.requests.length, beforeRetry + 2)
  assert.equal(biz.requests[beforeRetry].headers['idempotency-key'], otherKey)
  assert.equal(biz.requests[beforeRetry + 1].headers['idempotency-key'], otherKey)
})
test('createHttpTransport fails closed on un-derivable key args before token or HTTP', async (t) => {
  const token = await startTokenServer()
  const biz = await startServer((_req, res) => sendJson(res, 200, { ok: true }))
  t.after(async () => { await token.close(); await biz.close() })
  const manifest = validateManifest(makeManifest()).manifest
  const transport = makeTransport(token.origin, biz.origin, async () => ({ clientId: 'broker-client-a', clientSecret: 'secret-a' }))
  const result = await transport.execute({ manifest, operation: 'decision_routing', args: { ...VALID_ARGS, assistanceCaseId: 'not-a-uuid' } })
  assert.equal(result.errorCode, 'binding_error')
  assert.match(result.detail, /must be a UUID/)
  assert.equal(token.requests.length, 0)
  assert.equal(biz.requests.length, 0)
})
test('createHttpTransport preserves upstream workflow conflict and validation errors end-to-end', async (t) => {
  const token = await startTokenServer()
  const responses = [
    { status: 409, body: { error: { code: 'decision_revision_conflict', message: 'decision revision conflict' } }, headers: { 'x-request-id': 'req-conflict-1' } },
    { status: 422, body: { error: { code: 'invalid_question_draft', message: 'invalid question draft', details: { detail: 'options must contain at least one option' } } }, headers: { 'x-request-id': 'req-draft-422' } },
    { status: 503, body: { error: { code: 'unavailable', message: 'managed case birth is unproven' } }, headers: {} },
  ]
  let index = 0
  const biz = await startServer((_req, res) => {
    const next = responses[index++ % responses.length]
    sendJson(res, next.status, next.body, next.headers)
  })
  t.after(async () => { await token.close(); await biz.close() })
  const manifest = validateManifest(makeManifest()).manifest
  const transport = makeTransport(token.origin, biz.origin, async () => ({ clientId: 'broker-client-a', clientSecret: 'secret-a' }))
  const conflict = await transport.execute({ manifest, operation: 'decision_routing', args: VALID_ARGS })
  assert.deepEqual(conflict, { errorCode: 'decision_revision_conflict', status: 409, detail: 'decision revision conflict', requestId: 'req-conflict-1' })
  const invalidDraft = await transport.execute({ manifest, operation: 'decision_routing', args: VALID_ARGS })
  assert.deepEqual(invalidDraft, { errorCode: 'invalid_question_draft', status: 422, detail: 'options must contain at least one option', requestId: 'req-draft-422' })
  const unavailable = await transport.execute({ manifest, operation: 'decision_routing', args: VALID_ARGS })
  assert.deepEqual(unavailable, { errorCode: 'unavailable', status: 503, detail: 'managed case birth is unproven', requestId: null })
  const handlers = { decision_routing: async (_operation, args) => transport.execute({ manifest, operation: 'decision_routing', args }) }
  const envelope = await invoke(manifest, handlers, { operation: 'decision_routing', args: VALID_ARGS }, { resolvePrincipal: () => undefined })
  assert.equal(envelope.ok, false)
  assert.equal(envelope.error.code, 'decision_revision_conflict')
  assert.equal(envelope.error.status, 409)
  assert.equal(envelope.error.detail, 'decision revision conflict')
  assert.equal(envelope.error.requestId, 'req-conflict-1')
})
test('assistance manifests expose decision_routing and custody with declared follow-up errors', () => {
  const read = validateManifest(workflowAssistanceReadManifest)
  const action = validateManifest(workflowAssistanceActionManifest)
  assert.equal(read.ok, true, read.errors?.join('; '))
  assert.equal(action.ok, true, action.errors?.join('; '))
  const readOp = read.manifest.operations.find((op) => op.name === 'decision_routing')
  assert.equal(readOp.http.method, 'GET')
  assert.equal(readOp.http.path, '/internal/v1/assistance-cases/{assistanceCaseId}/decision-routing')
  const routing = action.manifest.operations.find((op) => op.name === 'decision_routing')
  assert.equal(routing.http.method, 'PUT')
  assert.equal(routing.http.path, '/internal/v1/assistance-cases/{assistanceCaseId}/decision-routing')
  assert.deepEqual(routing.http.idempotencyKey, DESCRIPTOR)
  assert.equal(routing.arguments.additionalProperties, false)
  assert.equal(routing.arguments.properties.expectedDecisionRevision.minimum, 0)
  assert.deepEqual(routing.arguments.properties.classification.enum, [
    'PERSONAL_DECISION', 'TECHNICAL', 'EFFECT_UNKNOWN', 'THIRD_PARTY_WAIT', 'EXISTING_DECISION', 'UNCLASSIFIED',
  ])
  assert.deepEqual(routing.arguments.properties.questionDraft.requiredWhen, { property: 'classification', equals: 'PERSONAL_DECISION' })
  assert.deepEqual(routing.arguments.properties.questionDraft.allowedOnlyWhen, { property: 'classification', equals: 'PERSONAL_DECISION' })
  assert.equal(routing.arguments.properties.questionDraft.nullable, true)
  assert.equal(routing.arguments.properties.questionDraft.properties.options.items.properties.consequence.nonBlank, true)
  const custody = action.manifest.operations.find((op) => op.name === 'custody')
  assert.equal(custody.http.method, 'PUT')
  assert.equal(custody.http.path, '/internal/v1/assistance-cases/{assistanceCaseId}/decision-routing/{decisionRevision}/custody/{requestId}')
  assert.deepEqual(custody.http.pathParams, ['assistanceCaseId', 'decisionRevision', 'requestId'])
  assert.equal(custody.http.idempotencyKey, undefined)
  assert.deepEqual(custody.arguments.properties.custodyState.enum, ['ACCEPTED', 'WAITING'])
  assert.equal(custody.arguments.properties.decisionRevision.minimum, 1)
  assert.equal(custody.arguments.properties.receiptRef.nullable, true)
  assert.equal(custody.arguments.additionalProperties, false)
  const actionCodes = action.manifest.errors.map((entry) => entry.code)
  const readCodes = read.manifest.errors.map((entry) => entry.code)
  for (const code of [
    'decision_routing_guard_failed', 't3_escalation_locked', 'managed_routing_not_applicable',
    'decision_routing_not_found', 'decision_revision_conflict', 'publication_conflict',
    'custody_conflict', 'custody_actor_mismatch', 'custody_evidence_incomplete',
    'workflow_state_version_conflict', 'assistance_status_conflict', 'unavailable', 'assistance_open',
    'assistance_case_not_found', 'question_draft_required', 'question_draft_forbidden',
    'invalid_question_draft', 'recipient_designation_inactive', 'invalid_decision_revision',
    'invalid_source_metadata', 'missing_idempotency_key', 'publication_digest', 'storage_error',
    'invalid_custody_state', 'invalid_custody_receipt',
  ]) assert.ok(actionCodes.includes(code), `missing action error ${code}`)
  for (const code of [
    'decision_routing_guard_failed', 't3_escalation_locked', 'managed_routing_not_applicable',
    'decision_routing_not_found', 'decision_revision_conflict', 'publication_conflict',
    'custody_conflict', 'custody_actor_mismatch', 'custody_evidence_incomplete',
    'workflow_state_version_conflict', 'assistance_status_conflict', 'unavailable', 'assistance_open',
  ]) assert.ok(readCodes.includes(code), `missing read error ${code}`)
  assert.ok(actionCodes.includes('service_unavailable'))
  const escalate = action.manifest.operations.find((op) => op.name === 'escalate_to_human')
  for (const code of ['decision_routing_guard_failed', 't3_escalation_locked', 'managed_routing_not_applicable', 'unavailable', 'assistance_open']) {
    assert.ok(escalate.errors.includes(code), code)
  }
})

test('follow-up manifests reject undeclared model fields and send custody to the exact path', async (t) => {
  const token = await startTokenServer()
  const biz = await startServer((_req, res, entry) => {
    if (entry.method === 'PUT' && entry.pathname.endsWith('/custody')) {
      return sendJson(res, 200, { decisionRevision: 2, custodyState: 'ACCEPTED' })
    }
    sendJson(res, 200, { status: 'OK' })
  })
  t.after(async () => { await token.close(); await biz.close() })
  const action = validateManifest(workflowAssistanceActionManifest).manifest
  const transport = makeTransport(token.origin, biz.origin, async () => ({ clientId: 'broker-client-a', clientSecret: 'secret-a' }))
  const invokeAction = (operation, args) => invoke(
    action, createHttpHandlers(action, transport), { operation, args }, { resolvePrincipal: () => undefined },
  )
  const forbidden = await invokeAction('decision_routing', {
    ...VALID_ARGS, evidenceRefs: [], disposition: {},
    principalId: HUMAN_ID, idempotencyKey: 'ik-forged', authorization: 'Bearer forged',
  })
  assert.equal(forbidden.ok, false)
  assert.equal(forbidden.error.code, 'invalid_arguments')
  assert.equal(biz.requests.length, 0)
  const missingDraft = await invokeAction('decision_routing', {
    ...VALID_ARGS, classification: 'PERSONAL_DECISION', evidenceRefs: [], disposition: {},
  })
  assert.equal(missingDraft.ok, false)
  const forbiddenDraft = await invokeAction('decision_routing', {
    ...VALID_ARGS, classification: 'TECHNICAL', evidenceRefs: [], disposition: {}, questionDraft: VALID_DRAFT,
  })
  assert.equal(forbiddenDraft.ok, false)
  assert.equal(biz.requests.length, 0)
  const routed = await invokeAction('decision_routing', { ...VALID_ARGS, evidenceRefs: [], disposition: {} })
  assert.equal(routed.ok, true)
  const expectedKey = createDerivedIdempotencyKey(DESCRIPTOR, { clientId: 'broker-client-a' }, VALID_ARGS)
  assert.equal(biz.requests[0].headers['idempotency-key'], expectedKey)
  assert.equal(biz.requests[0].pathname, `/internal/v1/assistance-cases/${CASE_ID}/decision-routing`)
  const custody = await invokeAction('custody', {
    assistanceCaseId: CASE_ID, decisionRevision: 2, requestId: REQUEST_ID,
    custodyState: 'ACCEPTED', receiptRef: null,
  })
  assert.equal(custody.ok, true)
  assert.equal(biz.requests[1].pathname,
    `/internal/v1/assistance-cases/${CASE_ID}/decision-routing/2/custody/${REQUEST_ID}`)
  assert.deepEqual(biz.requests[1].body, { custodyState: 'ACCEPTED', receiptRef: null })
  assert.equal(biz.requests[1].headers['idempotency-key'], undefined)
  const badRevision = await invokeAction('custody', {
    assistanceCaseId: CASE_ID, decisionRevision: 0, requestId: REQUEST_ID, custodyState: 'ACCEPTED',
  })
  assert.equal(badRevision.ok, false)
  assert.equal(badRevision.error.code, 'invalid_arguments')
  assert.equal(biz.requests.length, 2)
})
