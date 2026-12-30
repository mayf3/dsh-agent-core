/**
 * AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1 CTR-OF-001/002/003 — manifest data
 * for the decision routing and custody Broker operations.
 */

const strictUuid = (description) => ({
  type: 'string',
  pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$',
  description: description + ' (UUID).',
})

export const decisionRoutingCommonErrorCodes = [
  'decision_routing_guard_failed',
  't3_escalation_locked',
  'managed_routing_not_applicable',
  'decision_routing_not_found',
  'decision_revision_conflict',
  'publication_conflict',
  'custody_conflict',
  'custody_actor_mismatch',
  'custody_evidence_incomplete',
  'workflow_state_version_conflict',
  'assistance_status_conflict',
  'unavailable',
  'assistance_open',
]

export const putDecisionRoutingErrorCodes = [
  'assistance_case_not_found',
  'question_draft_required',
  'question_draft_forbidden',
  'invalid_question_draft',
  'recipient_designation_inactive',
  'invalid_decision_revision',
  'invalid_source_metadata',
  'missing_idempotency_key',
  'publication_digest',
  'storage_error',
]

export const putCustodyErrorCodes = [
  'invalid_custody_state',
  'invalid_custody_receipt',
]

/** Append follow-up error rows unless a richer existing row declares the code. */
export function withDecisionRoutingErrors(errors, codes) {
  const declared = new Set(errors.map((entry) => entry.code))
  return [...errors, ...codes.filter((code) => !declared.has(code)).map((code) => ({
    code,
    description: `Decision routing/custody failure (${code}).`,
  }))]
}

const questionDraftSchema = {
  type: 'object',
  nullable: true,
  requiredWhen: { property: 'classification', equals: 'PERSONAL_DECISION' },
  allowedOnlyWhen: { property: 'classification', equals: 'PERSONAL_DECISION' },
  additionalProperties: false,
  properties: {
    prompt: { type: 'string', nonBlank: true, description: 'Draft question prompt for the designated human.' },
    options: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          optionId: { type: 'string', nonBlank: true, description: 'Stable option identifier.' },
          label: { type: 'string', nonBlank: true, description: 'Human-readable option label.' },
          consequence: { type: 'string', nonBlank: true, description: 'Consequence of choosing the option.' },
        },
        required: ['optionId', 'label', 'consequence'],
      },
      description: 'One or more bounded decision options.',
    },
    recipientDesignationRef: strictUuid('Active human designation reference'),
  },
  required: ['prompt', 'options', 'recipientDesignationRef'],
}

export const decisionRoutingReadArguments = {
  type: 'object',
  additionalProperties: false,
  properties: { assistanceCaseId: strictUuid('Assistance case id') },
  required: ['assistanceCaseId'],
}

export const decisionRoutingArguments = {
  type: 'object',
  additionalProperties: false,
  properties: {
    assistanceCaseId: strictUuid('Assistance case id'),
    expectedWorkflowStateVersion: { type: 'integer', minimum: 1, description: 'Expected workflow state version for CAS.' },
    expectedDecisionRevision: { type: 'integer', minimum: 0, description: 'Non-negative previous decision revision.' },
    classification: {
      type: 'string',
      enum: ['PERSONAL_DECISION', 'TECHNICAL', 'EFFECT_UNKNOWN', 'THIRD_PARTY_WAIT', 'EXISTING_DECISION', 'UNCLASSIFIED'],
      description: 'Latest decision routing classification.',
    },
    evidenceRefs: { type: 'array', items: { type: 'json' }, description: 'For TECHNICAL supply a nonempty top-level array. Each verified original reference needs nonblank strings sourceType and id. Never infer references from status or reason.' },
    disposition: { type: 'json', description: 'For TECHNICAL self-intake use exactly {kind:"REPAIR"} without reason or nested evidenceRefs. The Broker binds the enabled Owner, original case and request command. A status/reason observation is not an offer.' },
    questionDraft: questionDraftSchema,
  },
  required: [
    'assistanceCaseId', 'expectedWorkflowStateVersion', 'expectedDecisionRevision',
    'classification', 'evidenceRefs', 'disposition',
  ],
}

export const custodyArguments = {
  type: 'object',
  additionalProperties: false,
  properties: {
    assistanceCaseId: strictUuid('Assistance case id'),
    decisionRevision: { type: 'integer', minimum: 1, description: 'Positive current decision revision.' },
    requestId: strictUuid('Custody request id'),
    custodyState: { type: 'string', enum: ['ACCEPTED', 'WAITING'], description: 'Custody acknowledgement state.' },
    receiptRef: { type: 'string', nullable: true, nonBlank: true, description: 'Optional custody receipt reference.' },
  },
  required: ['assistanceCaseId', 'decisionRevision', 'requestId', 'custodyState'],
}

export const decisionRoutingIdempotencyKey = {
  derive: 'sha256-json-array-v1',
  domain: 'workflow_assistance_action.decision_routing.v1',
  fields: [
    ['assistanceCaseId', 'uuid'],
    ['expectedWorkflowStateVersion', 'integer'],
    ['expectedDecisionRevision', 'integer'],
  ],
}

export const decisionRoutingErrorList = [
  'invalid_arguments', ...decisionRoutingCommonErrorCodes, ...putDecisionRoutingErrorCodes,
  'not_domain_owner', 'principal_not_found', 'principal_disabled', 'service_unavailable',
]

export const custodyErrorList = [
  'invalid_arguments', ...decisionRoutingCommonErrorCodes, ...putCustodyErrorCodes,
  'not_domain_owner', 'principal_not_found', 'principal_disabled', 'service_unavailable',
]
