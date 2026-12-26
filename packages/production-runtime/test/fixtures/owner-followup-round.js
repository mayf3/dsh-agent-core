import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ownerFollowupRequestDigest,
  ownerFollowupRequestId,
  validateOwnerFollowupPacket,
} from '../../src/workflow/owner-assistance-followup-contract.js'
import {
  createOwnerFollowupAcceptance,
} from '../../src/workflow/owner-assistance-followup-acceptance.js'
import {
  runOwnerFollowupRound,
} from '../../src/workflow/owner-assistance-followup-runner.js'

export const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111'
export const OTHER_WORKFLOW_ID = '77777777-7777-4777-8777-777777777777'
const VISIT_ID = '22222222-2222-4222-8222-222222222222'
export const OTHER_VISIT_ID = '88888888-8888-4888-8888-888888888888'
export const CASE_ID = '33333333-3333-4333-8333-333333333333'
export const OTHER_CASE_ID = '66666666-6666-4666-8666-666666666666'
const OWNER_PRINCIPAL = '44444444-4444-4444-8444-444444444444'
export const OTHER_OWNER = '99999999-9999-4999-8999-999999999999'
const SVC_PRINCIPAL = '55555555-5555-4555-8555-555555555555'
const POLLER = 'agt_workflow-poller'
const OWNER_AGENT = 'agt_domain-owner'
export const CUSTODY_REQUEST_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
export const NOW = Date.parse('2026-12-17T00:00:00.000Z')
export const DEADLINE = new Date(NOW + 15 * 60_000).toISOString()

export const PACKET = Object.freeze({
  phase: 'OWNER_FOLLOWUP',
  workflowInstanceId: WORKFLOW_ID,
  nodeVisitId: VISIT_ID,
  assistanceCaseId: CASE_ID,
  ownerPrincipalId: OWNER_PRINCIPAL,
  round: 1,
  reason: 'RECHECK',
})

export const REQUEST_ID = ownerFollowupRequestId(PACKET)
export const BASIS = Object.freeze({
  workflowStateVersion: 5,
  decisionRevision: 2,
  requestCommandId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  decisionCohort: 'MANAGED',
})

export function makePacket(overrides = {}) {
  return { ...PACKET, ...overrides }
}

export function makeDetail(overrides = {}) {
  const base = {
    assistanceCaseId: CASE_ID,
    workflowInstanceId: WORKFLOW_ID,
    nodeVisitId: VISIT_ID,
    currentNodeVisitId: VISIT_ID,
    custody: {
      assistanceCaseId: CASE_ID, custodyAssistanceCaseId: CASE_ID, decisionRevision: 2,
      custodyState: 'ACCEPTED', holderPrincipalId: OWNER_PRINCIPAL, receiptRef: 'custody-1',
    },
    workflowStateVersion: 5,
    requestCommandId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    decisionCohort: 'MANAGED',
    decisionRevision: 2,
    status: 'OWNER_PENDING',
    ownerFollowup: {
      ownerPrincipalId: OWNER_PRINCIPAL,
      round: 1,
      reason: 'RECHECK',
      state: 'PENDING',
      deadlineAt: DEADLINE,
      nextCheckAt: null,
    },
  }
  const merged = { ...base, ...overrides }
  if (overrides.ownerFollowup !== undefined) {
    merged.ownerFollowup = { ...base.ownerFollowup, ...overrides.ownerFollowup }
  }
  return merged
}

export function detailWithOwner(overrides) {
  return makeDetail({ ownerFollowup: overrides })
}

export function inputFor(packet = PACKET) {
  const validated = validateOwnerFollowupPacket(packet)
  if (!validated.ok) throw new Error(validated.detail)
  const canonical = validated.packet
  return {
    packet: canonical,
    requestId: ownerFollowupRequestId(canonical),
    requestDigest: ownerFollowupRequestDigest(canonical),
    service: { principalId: SVC_PRINCIPAL, principalType: 'service', clientId: 'svc-workflow' },
  }
}

export async function makeAcceptanceStore(t, { packet = PACKET, register = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'owner-followup-runner-'))
  chmodSync(dir, 0o700)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const principalAccess = {
    handlers: {
      agent_resolve_principal: {
        resolve: async () => ({ ok: true, result: { principalId: OWNER_PRINCIPAL, agentId: OWNER_AGENT } }),
      },
    },
  }
  const acceptance = createOwnerFollowupAcceptance({
    dir,
    principalAccess,
    pollerAgentId: POLLER,
    ownerChannels: [{
      ownerPrincipalId: OWNER_PRINCIPAL,
      agentId: OWNER_AGENT,
      enabled: true,
      capabilities: ['workflow.read', 'workflow.execute'],
      bindingId: 'bind-runner',
    }],
    clock: () => NOW,
  })
  if (register) {
    const accepted = await acceptance.accept(inputFor(packet))
    if (!accepted.ok) throw new Error(accepted.code)
  }
  return { dir, acceptance, store: acceptance.store }
}

export function makeIo({ detail, onDetail, onRouting, onInbox, onWrite, personal = false } = {}) {
  const calls = []
  const io = {
    readDetail: async (args) => {
      calls.push({ op: 'readDetail', args })
      if (onDetail !== undefined) return onDetail(calls.filter((call) => call.op === 'readDetail').length, args)
      return { ok: true, result: detail ?? makeDetail() }
    },
    readDecisionRouting: async (args) => {
      calls.push({ op: 'readDecisionRouting', args })
      if (onRouting !== undefined) return onRouting(args)
      const designation = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
      const routing = {
        assistanceCaseId: CASE_ID, decisionRevision: 2, workflowStateVersion: 5,
        classification: personal ? 'PERSONAL_DECISION' : 'TECHNICAL',
        disposition: { assistanceCaseId: CASE_ID, requestCommandId: BASIS.requestCommandId },
      }
      if (personal) {
        routing.workflowInstanceId = WORKFLOW_ID
        routing.nodeVisitId = VISIT_ID
        routing.questionDraftDigest = DRAFT_DIGEST
        routing.evidenceRefs = [{ sourceType: 'sample', id: 'sample-choice' }]
        routing.disposition = { kind: 'PERSONAL_DECISION', responsiblePrincipalId: designation }
        routing.questionDraft = {
          prompt: 'Select an option',
          options: [{ optionId: 'opt-a', label: 'Option A', consequence: 'Apply option A' }],
          recipientDesignationRef: designation,
        }
        routing.recipientDesignation = { designationRef: designation, active: true }
      }
      return { ok: true, result: routing }
    },
    readOwnerInbox: async (args) => {
      calls.push({ op: 'readOwnerInbox', args })
      if (onInbox !== undefined) return onInbox(args)
      return { ok: true, result: { items: [{ assistanceCaseId: CASE_ID }] } }
    },
  }
  for (const [method, op] of [
    ['classify', 'classify'],
    ['custody', 'custody'],
    ['resolve', 'resolve'],
    ['escalateToHuman', 'escalate_to_human'],
    ['reconcile', 'reconcile'],
  ]) {
    io[method] = async (args, context) => {
      calls.push({ op, args, context })
      if (onWrite && typeof onWrite[op] === 'function') return onWrite[op](args, context, calls)
      return { ok: true, result: { assistanceCaseId: CASE_ID, receipt: `${op}-ok` } }
    }
  }
  return { io, calls }
}

export function scriptedNext(items) {
  const queue = [...items]
  const calls = []
  const next = async (context) => {
    calls.push(context)
    if (queue.length === 0) return { kind: 'stop' }
    const item = queue.shift()
    return typeof item === 'function' ? item(context) : item
  }
  return { next, calls }
}

export function runRound({ store, io, next, packet = PACKET, ...options }) {
  return runOwnerFollowupRound({
    packet,
    store,
    io,
    nextSuggestion: next,
    // A synthetic independent gate isolates intent persistence in runner tests.
    retestGate: () => ({ ok: true, verified: true }),
    clock: () => NOW,
    ...options,
  })
}

export function writeSuggestion(operation, payload, basis = BASIS) {
  return {
    kind: 'write',
    operation,
    ...(operation === 'reconcile' ? {} : { payload }),
    basis,
  }
}

export function classifyPayload(overrides = {}) {
  return {
    expectedWorkflowStateVersion: 5,
    expectedDecisionRevision: 2,
    classification: 'TECHNICAL',
    evidenceRefs: [{ kind: 'log', ref: 'ev-1' }],
    disposition: { assistanceCaseId: CASE_ID, requestCommandId: BASIS.requestCommandId },
    ...overrides,
  }
}

export function custodyPayload(overrides = {}) {
  return { decisionRevision: 2, custodyState: 'ACCEPTED', ...overrides }
}

export function resolvePayload(overrides = {}) {
  return { expectedWorkflowStateVersion: 5, resolution: { message: 'blocker fixed' }, ...overrides }
}

export const DRAFT_DIGEST = 'a'.repeat(64)

export function escalatePayload(overrides = {}) {
  return {
    expectedWorkflowStateVersion: 5,
    escalation: {
      message: 'Select an option',
      supportingPayload: { decisionRouting: { decisionRevision: 2, questionDraftDigest: DRAFT_DIGEST } },
    },
    ...overrides,
  }
}

export function humanReadback(overrides = {}) {
  return makeDetail({
    status: 'HUMAN_REQUIRED', workflowStateVersion: 6,
    escalatedByPrincipalId: OWNER_PRINCIPAL,
    escalation: escalatePayload().escalation, ...overrides,
  })
}

export function never() {
  return new Promise(() => {})
}
