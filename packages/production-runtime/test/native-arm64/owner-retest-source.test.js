import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'
import { issueRetestRecord } from '../../src/workflow/owner-round/retest-issuer.js'
import { independentOwnerInputs } from '../../src/workflow/owner-round/retest-source.js'
import { createBoundOwner } from '../../src/workflow/owner-round/provider.js'

function setup() {
  const now = Date.now()
  const at = offset => new Date(now + offset).toISOString()
  const hash = c => c.repeat(64)
  const worker = randomUUID()
  const binding = { ownerPrincipalId: randomUUID(), agentId: 'agt_owner', bindingId: 'owner-test',
    enabled: true, capabilities: ['workflow.read', 'workflow.execute'] }
  const verifier = { verifierId: 'inspector', authorizedRole: 'independent-retest', source: 'controlled-installer' }
  const service = { servicePrincipalId: randomUUID(), servicePrincipalType: 'service', serviceClientId: 'svc-workflow' }
  const definitionVersionId = randomUUID()
  const probeHash = hash('d')
  const scope = { definitionVersionId, nodeId: randomUUID(), probeHash, escalationPrincipalId: randomUUID(), domainId: randomUUID(),
    definitionKey: 'review', nodeKey: 'checking', validFromMs: now - 60_000, expiresAtMs: now + 60_000 }
  const approval = { scope, binding, verifier, service }
  const coordinates = { decisionCohort: 'MANAGED', decisionRevision: 1, decisionRevisionAbsent: false,
    expectedWorkflowStateVersion: 2, assistanceCaseId: randomUUID(), nodeVisitId: randomUUID(),
    ownerPrincipalId: binding.ownerPrincipalId, round: 2, requestCommandId: randomUUID(), workflowInstanceId: randomUUID() }
  const origin = { commandType: 'SYSTEM_EXECUTION_ESCALATION', systemCommandId: randomUUID(),
    requestedByPrincipalId: scope.escalationPrincipalId, assistanceCaseId: coordinates.assistanceCaseId,
    requestCommandId: coordinates.requestCommandId }
  const operation = randomUUID()
  const audit = [1, 2, 3].map(generation => ({ generation, operation, worker,
    attemptRef: attemptIdFor(coordinates.nodeVisitId, generation), termination: 'TERMINATED',
    coverage: 'INCLUDING_CHILDREN_AND_EXTERNAL_TARGETS', measuredAt: at(-1100),
    recordHash: hash(String(generation)), unresolved: 0, outcome: 'NO_EFFECT' }))
  const attemptRef = audit[2].attemptRef
  const facts = { origin, coordinates, worker, custodyAccepted: true,
    definitionKey: scope.definitionKey, domainId: scope.domainId, nodeKey: scope.nodeKey,
    attempt: { originalOperationRef: operation, attemptRef },
    observedAt: at(-500), createdAt: at(-20_000), deadlineAt: at(300_000) }
  const common = { attemptRef, worker, operation, probeHash, readOnly: true }
  const failure = { ...common, recordHash: hash('a'), measuredAt: at(-21_000), result: 'BLOCKED' }
  const retest = { ...common, recordHash: hash('b'), measuredAt: at(-1500), result: 'CLEARED' }
  const originals = { coordinates, verifier, bindingId: binding.bindingId,
    checkedAt: at(-1000), failure, retest, audit, definitionVersionId }
  const projection = { attemptCount: 3, facts, definitionVersionId }
  const { receipt } = issueRetestRecord(approval, projection, originals)
  const record = { originals, projection, receipt }
  const key = { assistanceCaseId: coordinates.assistanceCaseId, round: coordinates.round }
  return { approval, record, key, grant: structuredClone(approval) }
}

test('installer consumes exactly one same-round publication and sees live revocation', async () => {
  const live = setup()
  const seen = []
  const access = independentOwnerInputs({
    approval: live.approval, readDelegation: () => live.grant,
    readPublished: locator => { seen.push(locator); return live.record },
  })
  assert.equal(createBoundOwner(access).channels.length, 1)
  const result = await access.readReceipt(live.key)
  assert.deepEqual(seen, [live.key])
  assert.deepEqual(result, live.record.receipt)
  assert.equal(result.businessEffectReplayed, false)
  assert.equal(await access.readReceipt({ ...live.key, round: 1 }), undefined)
  assert.equal(await access.readReceipt({ ...live.key, assistanceCaseId: randomUUID() }), undefined)
  live.grant = null
  assert.equal(await access.readReceipt(live.key), undefined)
  live.grant = live.approval
  assert.equal(await access.readReceipt(live.key), undefined)
  assert.equal(seen.length, 3)
})

test('same locator gets one bounded wait for absence only', async () => {
  const off = setup()
  const ok = setup()
  const seen = []
  const check = live => independentOwnerInputs({
    approval: live.approval, readDelegation: () => live.grant,
    readPublished: key => { seen.push(key); return live.published },
  }).readReceipt(live.key)
  const result = Promise.all([check(off), check(ok)])
  await new Promise(resolve => setTimeout(resolve, 50))
  off.grant = undefined
  ok.published = ok.record
  assert.deepEqual(await result, [undefined, ok.record.receipt])
  assert.deepEqual(seen, [off.key, ok.key, ok.key])
})

test('altered receipt and failed read do not wait or fall back', async () => {
  const { approval, key, record } = setup()
  let reads = 0
  record.receipt.blockerCleared = false
  const access = independentOwnerInputs({ approval, readDelegation: () => approval,
    readPublished: () => {
      reads++
      if (reads === 1) return record
      throw new Error('not permitted')
    } })
  assert.equal(await access.readReceipt(key), undefined)
  await assert.rejects(access.readReceipt(key), /not permitted/)
  assert.equal(reads, 2)
})

test('a receipt cannot move with the publication to another template version', async () => {
  const { approval, key, record } = setup()
  const id = randomUUID()
  approval.scope.definitionVersionId = record.projection.definitionVersionId = record.originals.definitionVersionId = id
  const access = independentOwnerInputs({ approval, readDelegation: () => approval, readPublished: () => record })
  assert.equal(await access.readReceipt(key), undefined)
})

const invalid = {
  'contradictory original fields': o => { o.audit[0].externalEffect = 'APPLIED' },
  'coerced timestamp': o => { o.audit[0].measuredAt = [o.audit[0].measuredAt] },
  'conflicting clearance': o => { o.unresolved = 1 },
  'probe used as receipt': o => { o.audit[0].recordHash = o.retest.probeHash },
  'prior probe from another revision': o => { o.definitionVersionId = randomUUID() },
  'different probe': o => { o.retest.probeHash = '0'.repeat(64) },
  'different inspector': o => { o.verifier = { ...o.verifier, verifierId: 'other' } },
  'not cleared': o => { o.retest.result = 'BLOCKED' },
  'stale': o => { o.retest.measuredAt = new Date(0).toISOString() },
  'not read-only': o => { o.failure.readOnly = false },
  'missing generation': o => { o.audit.shift() },
  'another dispatch': o => { o.audit[1].operation = randomUUID() },
  'unsettled': o => { o.audit[0].termination = 'UNKNOWN' },
  'repeated effect proof': o => { o.audit[0].recordHash = o.audit[2].recordHash },
  'partial coverage': o => { o.audit[1].coverage = 'ONLY_PARENT' },
  'unresolved external target': o => { o.audit[2].unresolved = 1 },
  'existing effect': o => { o.audit[0].outcome = 'APPLIED' },
  'wrong original request': (_, p) => { p.facts.origin.requestCommandId = randomUUID() },
  'not in custody': (_, p) => { p.facts.custodyAccepted = false },
  'late evidence': (_, p) => { p.facts.deadlineAt = new Date(0).toISOString() },
}
for (const [name, change] of Object.entries(invalid)) test('reject ' + name, () => {
  const { approval, record: { projection, originals } } = setup()
  change(originals, projection)
  assert.throws(() => issueRetestRecord(approval, projection, originals))
})
