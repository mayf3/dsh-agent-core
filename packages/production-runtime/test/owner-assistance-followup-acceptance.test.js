import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import {
  ownerFollowupRequestDigest,
  ownerFollowupRequestId,
  validateOwnerFollowupPacket,
} from '../src/workflow/owner-assistance-followup-contract.js'
import {
  OWNER_FOLLOWUP_RECORD_KIND,
  OWNER_FOLLOWUP_RECORD_VERSION,
  OWNER_FOLLOWUP_STATES,
  OWNER_FOLLOWUP_STEPS,
  OwnerFollowupAcceptanceStore,
  createOwnerFollowupAcceptance,
  verifyOwnerFollowupAuthority,
} from '../src/workflow/owner-assistance-followup-acceptance.js'
import {
  OWNER_ASSISTANCE_FOLLOWUP_PATH,
  handleOwnerAssistanceFollowupRequest,
} from '../src/workflow/owner-assistance-followup.js'

const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111'
const VISIT_ID = '22222222-2222-4222-8222-222222222222'
const CASE_ID = '33333333-3333-4333-8333-333333333333'
const CASE_ID_2 = '66666666-6666-4666-8666-666666666666'
const OWNER_PRINCIPAL = '44444444-4444-4444-8444-444444444444'
const SVC_PRINCIPAL = '55555555-5555-4555-8555-555555555555'
const POLLER = 'agt_workflow-poller'
const OWNER_AGENT = 'agt_domain-owner'
const OTHER_AGENT = 'agt_other-owner'
const BINDING_ID = 'bind-owner-a'
const SERVICE_CLIENT_ID = 'svc-workflow'
const SECRET = 'TOP-SECRET-token-private-body-model-output'

const PACKET = Object.freeze({
  phase: 'OWNER_FOLLOWUP',
  workflowInstanceId: WORKFLOW_ID,
  nodeVisitId: VISIT_ID,
  assistanceCaseId: CASE_ID,
  ownerPrincipalId: OWNER_PRINCIPAL,
  round: 1,
  reason: 'RECHECK',
})

const SERVICE = Object.freeze({
  principalId: SVC_PRINCIPAL,
  principalType: 'service',
  clientId: SERVICE_CLIENT_ID,
})

const CONFIG = Object.freeze({
  servicePrincipalId: SVC_PRINCIPAL,
  servicePrincipalType: 'service',
  serviceClientId: SERVICE_CLIENT_ID,
  restrictedOwnerChannel: true,
})

function makePacket(overrides = {}) {
  return { ...PACKET, ...overrides }
}

function makeTempDir(t, prefix = 'owner-followup-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  chmodSync(dir, 0o700)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createClock(start = 1_700_000_000_000) {
  let current = start
  const clock = () => current
  clock.advance = (ms = 1_000) => {
    current += ms
    return current
  }
  return clock
}

function makeBinding(overrides = {}) {
  return {
    ownerPrincipalId: OWNER_PRINCIPAL,
    agentId: OWNER_AGENT,
    enabled: true,
    capabilities: ['workflow.read', 'workflow.execute'],
    bindingId: BINDING_ID,
    ...overrides,
  }
}

function makePrincipalAccess({
  resolved = { principalId: OWNER_PRINCIPAL, agentId: OWNER_AGENT },
  resolve,
} = {}) {
  const calls = []
  const principalAccess = {
    handlers: {
      agent_resolve_principal: {
        resolve: async (args, context) => {
          calls.push({ args, context })
          if (resolve !== undefined) return resolve(args, context)
          return { ok: true, result: resolved }
        },
      },
    },
  }
  return { principalAccess, calls }
}

function makeAcceptance({
  dir,
  bindings = [makeBinding()],
  principal = {},
  clock = createClock(),
  pollerAgentId = POLLER,
  processorLockTimeoutMs,
} = {}) {
  const { principalAccess, calls } = makePrincipalAccess(principal)
  const acceptance = createOwnerFollowupAcceptance({
    dir,
    principalAccess,
    pollerAgentId,
    ownerChannels: bindings,
    clock,
    ...(processorLockTimeoutMs === undefined ? {} : { processorLockTimeoutMs }),
  })
  return { acceptance, calls, bindings, clock, store: acceptance.store }
}

function inputFor(packet = PACKET, overrides = {}) {
  const validated = validateOwnerFollowupPacket(packet)
  assert.equal(validated.ok, true, `test packet invalid: ${validated.detail}`)
  const canonical = validated.packet
  return {
    packet: canonical,
    requestId: ownerFollowupRequestId(canonical),
    requestDigest: ownerFollowupRequestDigest(canonical),
    service: { ...SERVICE },
    ...overrides,
  }
}

function readRawRecord(dir, packet = PACKET) {
  const key = ownerFollowupRequestId(packet)
  const store = new OwnerFollowupAcceptanceStore({ dir })
  return readFileSync(store.recordPath(key), 'utf8')
}

function recordKeys(record) {
  return Object.keys(record)
}

function deadPid() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const child = spawnSync(process.execPath, ['-e', ''])
    const pid = child.pid
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error?.code === 'ESRCH') return pid
    }
  }
  throw new Error('unable to find a reaped PID for lock tests')
}

test('CTR-OF-005: install-private store directory and construction are fail-closed', (t) => {
  const parent = makeTempDir(t)
  const insecure = join(parent, 'insecure')
  mkdirSync(insecure)
  chmodSync(insecure, 0o755)
  assert.throws(
    () => new OwnerFollowupAcceptanceStore({ dir: insecure }),
    (error) => error.code === 'store_not_private',
  )

  const real = join(parent, 'real')
  mkdirSync(real, { mode: 0o700 })
  const link = join(parent, 'link')
  symlinkSync(real, link)
  assert.throws(
    () => new OwnerFollowupAcceptanceStore({ dir: link }),
    (error) => error.code === 'store_not_private',
  )

  assert.throws(
    () => new OwnerFollowupAcceptanceStore({ dir: 'relative/path' }),
    (error) => error.code === 'store_not_private',
  )
  assert.throws(
    () => new OwnerFollowupAcceptanceStore({ dir: `${real}/` }),
    (error) => error.code === 'store_not_private',
  )

  const nested = join(parent, 'created-private')
  const { acceptance } = makeAcceptance({ dir: nested })
  assert.equal(statSync(nested).mode & 0o777, 0o700)
  assert.equal(lstatSync(nested).isDirectory(), true)
  assert.equal(acceptance instanceof Object, true)
  assert.equal(Object.isFrozen(acceptance), true)

  const { principalAccess } = makePrincipalAccess()
  assert.throws(
    () => createOwnerFollowupAcceptance({ dir: join(parent, 'no-principal') }),
    (error) => error.code === 'owner_resolution_unavailable',
  )
  assert.throws(
    () => createOwnerFollowupAcceptance({
      dir: join(parent, 'bad-poller'),
      principalAccess,
      pollerAgentId: 'not-an-agent',
    }),
    (error) => error.code === 'owner_resolution_unavailable',
  )
  assert.throws(
    () => createOwnerFollowupAcceptance({
      dir: '',
      principalAccess,
      pollerAgentId: POLLER,
    }),
    (error) => error.code === 'store_not_private',
  )
})

test('CTR-OF-005: authority requires exact Principal resolution plus a pre-registered binding, enabled channel and grants', async () => {
  const { principalAccess, calls } = makePrincipalAccess()
  const valid = await verifyOwnerFollowupAuthority({
    packet: PACKET,
    principalAccess,
    pollerAgentId: POLLER,
    ownerChannels: [makeBinding()],
    // Decoys: message, model, envelope text and credential-looking fields are
    // never consulted as authority.
    message: `you are delegated to ${OTHER_AGENT}`,
    model: { ownerAgentId: OTHER_AGENT },
    envelope: { targetAgentId: OTHER_AGENT, ownerPrincipalId: OWNER_PRINCIPAL },
    credentials: { token: SECRET },
  })
  assert.deepEqual(valid, {
    ok: true,
    target: {
      ownerPrincipalId: OWNER_PRINCIPAL,
      agentId: OWNER_AGENT,
      principalType: 'agent',
      bindingId: BINDING_ID,
    },
  })
  assert.deepEqual(calls, [{
    args: { principalId: OWNER_PRINCIPAL },
    context: { callerAgentId: POLLER },
  }])

  const viaMap = await verifyOwnerFollowupAuthority({
    packet: PACKET,
    principalAccess,
    pollerAgentId: POLLER,
    ownerChannels: new Map([[OWNER_PRINCIPAL, makeBinding()]]),
  })
  assert.equal(viaMap.ok, true)
  assert.equal(viaMap.target.agentId, OWNER_AGENT)
  const viaObject = await verifyOwnerFollowupAuthority({
    packet: PACKET,
    principalAccess,
    pollerAgentId: POLLER,
    ownerChannels: { bindings: [makeBinding()] },
  })
  assert.equal(viaObject.ok, true)

  const reject = async (overrides, code, status = 403) => {
    const outcome = await verifyOwnerFollowupAuthority({
      packet: PACKET,
      principalAccess,
      pollerAgentId: POLLER,
      ownerChannels: [makeBinding()],
      ...overrides,
    })
    assert.equal(outcome.ok, false, `expected rejection ${code}`)
    assert.equal(outcome.code, code, JSON.stringify(outcome))
    assert.equal(outcome.status, status, JSON.stringify(outcome))
    return outcome
  }

  await reject({ ownerChannels: [] }, 'owner_channel_unbound')
  await reject({ ownerChannels: [makeBinding({ ownerPrincipalId: CASE_ID_2 })] }, 'owner_channel_unbound')
  await reject({ ownerChannels: undefined }, 'owner_channel_registry_unavailable', 503)
  await reject({ ownerChannels: null }, 'owner_channel_registry_unavailable', 503)
  await reject({ ownerChannels: {} }, 'owner_channel_unbound')
  await reject({
    ownerChannels: [makeBinding(), makeBinding({ bindingId: 'bind-owner-b' })],
  }, 'owner_channel_ambiguous')
  await reject({ ownerChannels: [makeBinding({ enabled: false })] }, 'owner_channel_disabled')
  await reject({
    ownerChannels: [makeBinding({ capabilities: ['workflow.read'] })],
  }, 'owner_channel_grant_mismatch')
  await reject({
    ownerChannels: [makeBinding({ capabilities: ['workflow.execute'] })],
  }, 'owner_channel_grant_mismatch')
  await reject({
    ownerChannels: [makeBinding({ capabilities: 'workflow.read' })],
  }, 'owner_channel_grant_mismatch')
  await reject({
    ownerChannels: [makeBinding({ extra: true })],
  }, 'owner_channel_invalid')
  await reject({
    ownerChannels: [makeBinding({ agentId: 'bad agent' })],
  }, 'owner_channel_invalid')
  await reject({
    ownerChannels: [makeBinding({ principalType: 'human' })],
  }, 'owner_channel_invalid')
  await reject({
    ownerChannels: [makeBinding({ channelId: 'bind-other' })],
  }, 'owner_channel_invalid')

  // Identity drift: resolution returns a different Agent than the pre-registered binding.
  const driftAccess = makePrincipalAccess({
    resolved: { principalId: OWNER_PRINCIPAL, agentId: OTHER_AGENT },
  }).principalAccess
  const drift = await verifyOwnerFollowupAuthority({
    packet: PACKET,
    principalAccess: driftAccess,
    pollerAgentId: POLLER,
    ownerChannels: [makeBinding()],
  })
  assert.equal(drift.ok, false)
  assert.equal(drift.status, 403)
  assert.equal(drift.code, 'owner_channel_identity_drift')

  // Resolver caller can never be the delegated Owner target.
  const pollerAccess = makePrincipalAccess({
    resolved: { principalId: OWNER_PRINCIPAL, agentId: POLLER },
  }).principalAccess
  const pollerTarget = await verifyOwnerFollowupAuthority({
    packet: PACKET,
    principalAccess: pollerAccess,
    pollerAgentId: POLLER,
    ownerChannels: [makeBinding({ agentId: POLLER })],
  })
  assert.equal(pollerTarget.ok, false)
  assert.equal(pollerTarget.status, 403)
  assert.equal(pollerTarget.code, 'owner_channel_invalid')

  // Principal resolution failures: disabled/suspended identities are 403,
  // transport/unavailability is 503.
  for (const [errorCode, expectedStatus] of [
    ['principal_disabled', 403],
    ['principal_not_found', 403],
    ['principal_not_agent', 403],
    ['agent_mapping_missing', 403],
    ['target_disabled', 403],
    ['target_not_found', 403],
    ['identity_resolution_ambiguous', 403],
    ['identity_resolution_unavailable', 503],
    ['transport_failure', 503],
  ]) {
    const failed = await verifyOwnerFollowupAuthority({
      packet: PACKET,
      principalAccess: makePrincipalAccess({
        resolve: async () => ({ ok: false, error: { code: errorCode } }),
      }).principalAccess,
      pollerAgentId: POLLER,
      ownerChannels: [makeBinding()],
    })
    assert.equal(failed.ok, false)
    assert.equal(failed.code, errorCode)
    assert.equal(failed.status, expectedStatus, errorCode)
  }

  const thrown = await verifyOwnerFollowupAuthority({
    packet: PACKET,
    principalAccess: makePrincipalAccess({
      resolve: async () => { throw new Error('auth offline') },
    }).principalAccess,
    pollerAgentId: POLLER,
    ownerChannels: [makeBinding()],
  })
  assert.equal(thrown.status, 503)
  assert.equal(thrown.code, 'owner_resolution_unavailable')

  const disabledResult = await verifyOwnerFollowupAuthority({
    packet: PACKET,
    principalAccess: makePrincipalAccess({
      resolved: { principalId: OWNER_PRINCIPAL, agentId: OWNER_AGENT, enabled: false },
    }).principalAccess,
    pollerAgentId: POLLER,
    ownerChannels: [makeBinding()],
  })
  assert.equal(disabledResult.status, 403)
  assert.equal(disabledResult.code, 'owner_principal_disabled')

  for (const result of [
    { principalId: OWNER_PRINCIPAL },
    { principalId: OWNER_PRINCIPAL, agentId: 'bad agent' },
    { principalId: CASE_ID_2, agentId: OWNER_AGENT },
  ]) {
    const invalidResult = await verifyOwnerFollowupAuthority({
      packet: PACKET,
      principalAccess: makePrincipalAccess({ resolved: result }).principalAccess,
      pollerAgentId: POLLER,
      ownerChannels: [makeBinding()],
    })
    assert.equal(invalidResult.status, 403)
    assert.equal(invalidResult.code, 'owner_resolution_invalid')
  }

  const noSeam = await verifyOwnerFollowupAuthority({
    packet: PACKET,
    principalAccess: null,
    pollerAgentId: POLLER,
    ownerChannels: [makeBinding()],
  })
  assert.equal(noSeam.status, 503)
  assert.equal(noSeam.code, 'owner_resolution_unavailable')

  const badPoller = await verifyOwnerFollowupAuthority({
    packet: PACKET,
    principalAccess,
    pollerAgentId: 'not-an-agent',
    ownerChannels: [makeBinding()],
  })
  assert.equal(badPoller.status, 503)
  assert.equal(badPoller.code, 'owner_resolution_unavailable')

  const badPacket = await verifyOwnerFollowupAuthority({
    packet: { ...PACKET, round: 0 },
    principalAccess,
    pollerAgentId: POLLER,
    ownerChannels: [makeBinding()],
  })
  assert.equal(badPacket.status, 400)
  assert.equal(badPacket.code, 'invalid_arguments')
})

test('CTR-OF-005: atomic exclusive acceptance persists a versioned closed record before ACK and reuses exact duplicates', async (t) => {
  const dir = makeTempDir(t)
  const { acceptance, store, clock } = makeAcceptance({ dir })
  const input = inputFor()
  const recordPath = store.recordPath(input.requestId)

  const first = await acceptance.accept(input)
  assert.deepEqual(first, {
    ok: true,
    accepted: true,
    requestId: input.requestId,
    requestDigest: input.requestDigest,
  })
  // The durable record already exists and is complete when ACK resolves.
  const stat = lstatSync(recordPath)
  assert.equal(stat.isFile(), true)
  assert.equal(stat.mode & 0o777, 0o600)
  assert.equal(stat.nlink, 1)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('.tmp-')), [])
  const raw = readFileSync(recordPath, 'utf8')
  assert.equal(raw.endsWith('\n'), true)
  const record = JSON.parse(raw)
  assert.deepEqual(recordKeys(record).sort(), [
    'acceptedAtMs', 'failures', 'kind', 'packet', 'requestDigest', 'requestId',
    'resultRef', 'service', 'state', 'step', 'target', 'updatedAtMs', 'version', 'writeIntent',
  ])
  assert.equal(record.version, OWNER_FOLLOWUP_RECORD_VERSION)
  assert.equal(record.kind, OWNER_FOLLOWUP_RECORD_KIND)
  assert.equal(record.requestId, input.requestId)
  assert.equal(record.requestDigest, input.requestDigest)
  assert.deepEqual(record.packet, PACKET)
  assert.deepEqual(record.target, {
    ownerPrincipalId: OWNER_PRINCIPAL,
    agentId: OWNER_AGENT,
    principalType: 'agent',
    bindingId: BINDING_ID,
  })
  assert.deepEqual(record.service, SERVICE)
  assert.equal(record.state, OWNER_FOLLOWUP_STATES.ACCEPTED)
  assert.equal(record.step, OWNER_FOLLOWUP_STEPS.REGISTERED)
  assert.equal(record.acceptedAtMs, clock())
  assert.equal(record.updatedAtMs, clock())
  assert.equal(record.writeIntent, null)
  assert.equal(record.resultRef, null)
  assert.deepEqual(record.failures, [])

  // Same key + identity + body reuses the accepted record without rewriting.
  clock.advance()
  const duplicate = await acceptance.accept(input)
  assert.deepEqual(duplicate, {
    ok: true,
    accepted: true,
    requestId: input.requestId,
    requestDigest: input.requestDigest,
    reused: true,
  })
  assert.equal(readFileSync(recordPath, 'utf8'), raw)

  // Canonicalization of UUID case still maps to the same key/identity/body.
  const uppercase = inputFor({
    ...PACKET,
    workflowInstanceId: WORKFLOW_ID.toUpperCase(),
    nodeVisitId: VISIT_ID.toUpperCase(),
    assistanceCaseId: CASE_ID.toUpperCase(),
    ownerPrincipalId: OWNER_PRINCIPAL.toUpperCase(),
  })
  const uppercaseResult = await acceptance.accept(uppercase)
  assert.equal(uppercaseResult.ok, true)
  assert.equal(uppercaseResult.reused, true)
  assert.equal(readFileSync(recordPath, 'utf8'), raw)

  // Empty/partial acceptance receipts are rejected by the durable store API too.
  const storeDirect = await store.accept({
    packet: PACKET,
    requestId: input.requestId,
    requestDigest: input.requestDigest,
    target: { ownerPrincipalId: OWNER_PRINCIPAL, agentId: OWNER_AGENT, principalType: 'agent', bindingId: BINDING_ID },
    service: SERVICE,
  })
  assert.equal(storeDirect.ok, true)
  assert.equal(storeDirect.reused, true)
})

test('CTR-OF-005: concurrent accepts across store instances persist once and conflicts are 409 while storage faults are 503', async (t) => {
  const dir = makeTempDir(t)
  const first = makeAcceptance({ dir })
  const second = makeAcceptance({ dir })
  const input = inputFor()

  const [left, right] = await Promise.all([
    first.acceptance.accept(input),
    second.acceptance.accept(input),
  ])
  assert.equal(left.ok, true)
  assert.equal(right.ok, true)
  assert.equal(left.accepted, true)
  assert.equal(right.accepted, true)
  assert.equal(left.requestId, input.requestId)
  assert.equal(right.requestId, input.requestId)
  assert.equal([left.reused === true, right.reused === true].filter(Boolean).length, 1)
  const recordFiles = readdirSync(dir).filter((name) => name.startsWith('record-'))
  assert.equal(recordFiles.length, 1)
  const persisted = JSON.parse(readFileSync(join(dir, recordFiles[0]), 'utf8'))
  assert.equal(persisted.requestId, input.requestId)

  // Same key with a different body/packet conflicts (409) and changes nothing.
  const originalRaw = readFileSync(join(dir, recordFiles[0]), 'utf8')
  const differentBody = inputFor({ ...PACKET, reason: 'OWNER_CHANGED' })
  assert.equal(differentBody.requestId, input.requestId)
  assert.notEqual(differentBody.requestDigest, input.requestDigest)
  const conflict = await first.acceptance.accept(differentBody)
  assert.equal(conflict.status, 409)
  assert.equal(conflict.conflict, true)
  assert.equal(conflict.code, 'owner_followup_conflict')
  assert.equal(readFileSync(join(dir, recordFiles[0]), 'utf8'), originalRaw)

  // Same key/packet but changed target identity (agent/service/binding) conflicts at the store.
  const storeConflictAgent = await first.store.accept({
    packet: PACKET,
    requestId: input.requestId,
    requestDigest: input.requestDigest,
    target: { ownerPrincipalId: OWNER_PRINCIPAL, agentId: OTHER_AGENT, principalType: 'agent', bindingId: BINDING_ID },
    service: SERVICE,
  })
  assert.equal(storeConflictAgent.ok, false)
  assert.equal(storeConflictAgent.conflict, true)
  assert.equal(storeConflictAgent.code, 'owner_followup_conflict')
  const storeConflictBinding = await first.store.accept({
    packet: PACKET,
    requestId: input.requestId,
    requestDigest: input.requestDigest,
    target: { ownerPrincipalId: OWNER_PRINCIPAL, agentId: OWNER_AGENT, principalType: 'agent', bindingId: 'bind-other' },
    service: SERVICE,
  })
  assert.equal(storeConflictBinding.ok, false)
  assert.equal(storeConflictBinding.conflict, true)
  const storeConflictService = await first.store.accept({
    packet: PACKET,
    requestId: input.requestId,
    requestDigest: input.requestDigest,
    target: { ownerPrincipalId: OWNER_PRINCIPAL, agentId: OWNER_AGENT, principalType: 'agent', bindingId: BINDING_ID },
    service: { ...SERVICE, clientId: 'svc-other' },
  })
  assert.equal(storeConflictService.ok, false)
  assert.equal(storeConflictService.conflict, true)
  assert.equal(readFileSync(join(dir, recordFiles[0]), 'utf8'), originalRaw)

  // Corrupt/empty existing records are rejected with 503 and retained verbatim.
  const emptyDir = makeTempDir(t)
  const emptyEnv = makeAcceptance({ dir: emptyDir })
  const emptyInput = inputFor()
  const emptyPath = emptyEnv.store.recordPath(emptyInput.requestId)
  writeFileSync(emptyPath, '', { mode: 0o600 })
  chmodSync(emptyPath, 0o600)
  const emptyResult = await emptyEnv.acceptance.accept(emptyInput)
  assert.equal(emptyResult.status, 503)
  assert.equal(emptyResult.code, 'storage_error')
  assert.equal(readFileSync(emptyPath, 'utf8'), '')
  assert.equal(lstatSync(emptyPath).isFile(), true)

  const malformedDir = makeTempDir(t)
  const malformedEnv = makeAcceptance({ dir: malformedDir })
  const malformedPath = malformedEnv.store.recordPath(emptyInput.requestId)
  writeFileSync(malformedPath, '{"broken":', { mode: 0o600 })
  chmodSync(malformedPath, 0o600)
  const malformedResult = await malformedEnv.acceptance.accept(emptyInput)
  assert.equal(malformedResult.status, 503)
  assert.equal(malformedResult.code, 'storage_error')
  assert.equal(readFileSync(malformedPath, 'utf8'), '{"broken":')

  const schemaDir = makeTempDir(t)
  const schemaEnv = makeAcceptance({ dir: schemaDir })
  const schemaPath = schemaEnv.store.recordPath(emptyInput.requestId)
  writeFileSync(schemaPath, JSON.stringify({
    version: 2,
    kind: OWNER_FOLLOWUP_RECORD_KIND,
    token: SECRET,
  }), { mode: 0o600 })
  chmodSync(schemaPath, 0o600)
  const schemaRaw = readFileSync(schemaPath, 'utf8')
  const schemaResult = await schemaEnv.acceptance.accept(emptyInput)
  assert.equal(schemaResult.status, 503)
  assert.equal(schemaResult.code, 'storage_error')
  assert.equal(readFileSync(schemaPath, 'utf8'), schemaRaw)

  // Storage that cannot be written fails closed with 503 instead of ACKing.
  if (process.getuid?.() !== 0) {
    const readOnlyDir = makeTempDir(t)
    const readOnlyEnv = makeAcceptance({ dir: readOnlyDir })
    chmodSync(readOnlyDir, 0o500)
    try {
      const denied = await readOnlyEnv.acceptance.accept(inputFor())
      assert.equal(denied.ok, false)
      assert.equal(denied.status, 503)
      assert.equal(denied.code, 'storage_error')
    } finally {
      chmodSync(readOnlyDir, 0o700)
    }
  }
})

test('CTR-OF-005: invalid inputs are rejected without persistence', async (t) => {
  const dir = makeTempDir(t)
  const { acceptance, store } = makeAcceptance({ dir })
  const input = inputFor()

  const cases = [
    [null, 400],
    [[], 400],
    [{}, 400],
    [{ ...input, packet: { ...PACKET, round: 0 } }, 400],
    [{ ...input, packet: { ...PACKET, extra: true } }, 400],
    [{ ...input, requestId: 'wfassist-followup-wrong' }, 400],
    [{ ...input, requestDigest: 'a'.repeat(64) }, 400],
    [{ ...input, service: undefined }, 400],
    [{ ...input, service: { ...SERVICE, principalId: 'bad' } }, 400],
    [{ ...input, service: { ...SERVICE, token: SECRET } }, 400],
  ]
  for (const [candidate, status] of cases) {
    const result = await acceptance.accept(candidate)
    assert.equal(result.ok, false)
    assert.equal(result.status, status)
    assert.equal(result.code, 'invalid_arguments')
  }
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('record-')), [])

  const direct = await store.accept({
    packet: PACKET,
    requestId: input.requestId,
    requestDigest: input.requestDigest,
    target: { ownerPrincipalId: CASE_ID_2, agentId: OWNER_AGENT },
    service: SERVICE,
  })
  assert.equal(direct.ok, false)
  assert.equal(direct.code, 'invalid_arguments')
  const forbiddenTarget = await store.accept({
    packet: PACKET,
    requestId: input.requestId,
    requestDigest: input.requestDigest,
    target: { ownerPrincipalId: OWNER_PRINCIPAL, agentId: OWNER_AGENT, token: SECRET },
    service: SERVICE,
  })
  assert.equal(forbiddenTarget.ok, false)
  assert.equal(forbiddenTarget.code, 'invalid_arguments')
  const readMissing = await store.readRecord(input.requestId)
  assert.equal(readMissing.ok, false)
  assert.equal(readMissing.code, 'not_found')
  assert.equal((await store.readRecord('')).ok, false)
})

test('CTR-OF-005: already accepted items retain verifiable failures on authority drift/disable/unavailability', async (t) => {
  const dir = makeTempDir(t)
  const bindings = [makeBinding()]
  const clock = createClock()
  const first = makeAcceptance({ dir, bindings, clock })
  const input = inputFor()

  const accepted = await first.acceptance.accept(input)
  assert.equal(accepted.ok, true)
  const path = first.store.recordPath(input.requestId)
  const before = JSON.parse(readFileSync(path, 'utf8'))

  // Disabled channel: reject new authority, retain acceptance + failure.
  bindings[0] = makeBinding({ enabled: false })
  clock.advance()
  const disabled = await first.acceptance.accept(input)
  assert.equal(disabled.ok, false)
  assert.equal(disabled.status, 403)
  assert.equal(disabled.code, 'owner_channel_disabled')
  const afterDisabled = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(afterDisabled.state, OWNER_FOLLOWUP_STATES.ACCEPTED)
  assert.equal(afterDisabled.requestDigest, before.requestDigest)
  assert.equal(afterDisabled.failures.length, 1)
  assert.equal(afterDisabled.failures[0].code, 'owner_channel_disabled')
  assert.equal(afterDisabled.failures[0].step, 'AUTHORITY_CHECK')
  assert.equal(afterDisabled.failures[0].atMs, clock())
  assert.equal(afterDisabled.updatedAtMs, clock())
  assert.equal(JSON.stringify(afterDisabled).includes('pre-registered Owner channel is disabled'), false)
  assert.equal(JSON.stringify(afterDisabled).includes(SECRET), false)

  // Identity drift: resolved Agent differs from the pre-registered channel.
  bindings[0] = makeBinding()
  const driftEnv = makeAcceptance({
    dir,
    bindings,
    clock,
    principal: { resolved: { principalId: OWNER_PRINCIPAL, agentId: OTHER_AGENT } },
  })
  clock.advance()
  const drift = await driftEnv.acceptance.accept(input)
  assert.equal(drift.ok, false)
  assert.equal(drift.status, 403)
  assert.equal(drift.code, 'owner_channel_identity_drift')
  const afterDrift = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(afterDrift.state, OWNER_FOLLOWUP_STATES.ACCEPTED)
  assert.equal(afterDrift.failures.length, 2)
  assert.equal(afterDrift.failures[1].code, 'owner_channel_identity_drift')

  // Resolver outage: unavailable retains acceptance and records the failure.
  const outageEnv = makeAcceptance({
    dir,
    bindings,
    clock,
    principal: { resolve: async () => { throw new Error('auth offline') } },
  })
  clock.advance()
  const outage = await outageEnv.acceptance.accept(input)
  assert.equal(outage.ok, false)
  assert.equal(outage.status, 503)
  assert.equal(outage.code, 'owner_resolution_unavailable')
  const afterOutage = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(afterOutage.failures.length, 3)
  assert.equal(afterOutage.failures[2].code, 'owner_resolution_unavailable')

  // A brand-new packet under failed authority is NOT accepted (no new record).
  bindings[0] = makeBinding({ enabled: false })
  const round2 = inputFor({ ...PACKET, round: 2 })
  const rejectedNew = await first.acceptance.accept(round2)
  assert.equal(rejectedNew.status, 403)
  assert.equal(rejectedNew.code, 'owner_channel_disabled')
  assert.equal((await first.store.readRecord(round2.requestId)).code, 'not_found')

  // Restored authority reuses the original acceptance with its failure trail intact.
  bindings[0] = makeBinding()
  const reused = await first.acceptance.accept(input)
  assert.equal(reused.ok, true)
  assert.equal(reused.reused, true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).failures.length, 3)

  // Channel drift to a different bound Agent makes reuse a conflict (409).
  bindings[0] = makeBinding({ agentId: OTHER_AGENT, bindingId: 'bind-owner-b' })
  const reboundEnv = makeAcceptance({
    dir,
    bindings,
    clock,
    principal: { resolved: { principalId: OWNER_PRINCIPAL, agentId: OTHER_AGENT } },
  })
  const rebound = await reboundEnv.acceptance.accept(input)
  assert.equal(rebound.ok, false)
  assert.equal(rebound.status, 409)
  assert.equal(rebound.code, 'owner_followup_conflict')
})

test('CTR-OF-005: single active processor lock blocks concurrency and reaps only proven-dead owners after restart', async (t) => {
  const dir = makeTempDir(t)
  const { acceptance } = makeAcceptance({ dir })
  const lockPath = join(dir, 'processor.lock')

  const lease = await acceptance.acquireProcessor({ timeoutMs: 0 })
  assert.equal(lease.ok, true)
  assert.equal(typeof lease.token, 'string')
  assert.equal(typeof lease.release, 'function')
  const lockStat = lstatSync(lockPath)
  assert.equal(lockStat.isFile(), true)
  assert.equal(lockStat.mode & 0o777, 0o600)
  const lockBody = JSON.parse(readFileSync(lockPath, 'utf8'))
  assert.equal(lockBody.version, 1)
  assert.equal(lockBody.pid, process.pid)
  assert.equal(lockBody.token, lease.token)

  const second = await acceptance.acquireProcessor({ timeoutMs: 0 })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'processor_busy')
  let ran = false
  const blocked = await acceptance.withProcessor(async () => { ran = true }, { timeoutMs: 0 })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'processor_busy')
  assert.equal(ran, false)

  const released = await lease.release()
  assert.equal(released.ok, true)
  assert.equal(released.released, true)
  const releasedAgain = await lease.release()
  assert.equal(releasedAgain.ok, true)
  assert.equal(releasedAgain.released, false)

  // withProcessor acquires and releases even on thrown work.
  const executed = await acceptance.withProcessor(async () => 'done', { timeoutMs: 0 })
  assert.deepEqual(executed, { ok: true, value: 'done' })
  await assert.rejects(
    () => acceptance.withProcessor(async () => { throw new Error('processor boom') }, { timeoutMs: 0 }),
    /processor boom/,
  )
  const postThrow = await acceptance.acquireProcessor({ timeoutMs: 0 })
  assert.equal(postThrow.ok, true)

  // A new store instance/process observes the live lock; releasing via the new
  // lease must not destroy an owner it does not own.
  const restarted = makeAcceptance({ dir }).acceptance
  assert.equal((await restarted.acquireProcessor({ timeoutMs: 0 })).code, 'processor_busy')
  const newLease = await (async () => {
    await postThrow.release()
    return restarted.acquireProcessor({ timeoutMs: 0 })
  })()
  assert.equal(newLease.ok, true)
  assert.notEqual(newLease.token, postThrow.token)
  const staleRelease = await postThrow.release()
  assert.equal(staleRelease.ok, false)
  assert.equal(staleRelease.code, 'lock_not_owned')
  assert.equal((await restarted.acquireProcessor({ timeoutMs: 0 })).code, 'processor_busy')
  await newLease.release()

  // Written lock owned by a proven-dead PID is mechanically reaped on restart.
  const dead = deadPid()
  writeFileSync(lockPath, `${JSON.stringify({
    version: 1,
    pid: dead,
    token: 'dead-owner-token',
    acquiredAtMs: 1,
  })}\n`, { mode: 0o600 })
  chmodSync(lockPath, 0o600)
  const afterRestart = makeAcceptance({ dir }).acceptance
  const reaped = await afterRestart.acquireProcessor({ timeoutMs: 50 })
  assert.equal(reaped.ok, true, JSON.stringify(reaped))
  assert.notEqual(reaped.token, 'dead-owner-token')
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, reaped.token)
  await reaped.release()
  assert.equal(readdirSync(dir).includes('processor.lock'), false)

  // A live foreign owner (current PID) blocks until timeout without being reaped.
  writeFileSync(lockPath, `${JSON.stringify({
    version: 1,
    pid: process.pid,
    token: 'foreign-live-token',
    acquiredAtMs: 1,
  })}\n`, { mode: 0o600 })
  chmodSync(lockPath, 0o600)
  const liveBody = readFileSync(lockPath, 'utf8')
  const busy = await afterRestart.acquireProcessor({ timeoutMs: 0 })
  assert.equal(busy.ok, false)
  assert.equal(busy.code, 'processor_busy')
  assert.equal(readFileSync(lockPath, 'utf8'), liveBody)

  // Unverifiable lock content is retained for review, never auto-cleared.
  writeFileSync(lockPath, 'not-json', { mode: 0o600 })
  chmodSync(lockPath, 0o600)
  const unverifiable = await afterRestart.acquireProcessor({ timeoutMs: 0 })
  assert.equal(unverifiable.ok, false)
  assert.equal(unverifiable.code, 'storage_unverifiable')
  assert.equal(readFileSync(lockPath, 'utf8'), 'not-json')
})

test('CTR-OF-005: durable write-intent precedes writes, startup scan resumes accepted tasks and later rounds never overwrite unresolved intents', async (t) => {
  const dir = makeTempDir(t)
  const clock = createClock()
  const { acceptance, store } = makeAcceptance({ dir, clock })
  const round1 = inputFor({ ...PACKET, round: 1 })
  const round2 = inputFor({ ...PACKET, round: 2 })
  const round3 = inputFor({ ...PACKET, round: 3 })
  const otherCase = inputFor({ ...PACKET, assistanceCaseId: CASE_ID_2, round: 1 })

  for (const item of [round1, round2, round3, otherCase]) {
    const accepted = await acceptance.accept(item)
    assert.equal(accepted.ok, true)
  }
  clock.advance()

  // Startup scan surfaces all accepted-but-unwritten tasks and no unresolved intents.
  const initialScan = await acceptance.scanRecovery()
  assert.equal(initialScan.ok, true)
  assert.deepEqual(
    initialScan.acceptedUnwritten.map((record) => record.requestId).sort(),
    [round1, round2, round3, otherCase].map((item) => item.requestId).sort(),
  )
  assert.deepEqual(initialScan.unresolvedWriteIntents, [])
  assert.deepEqual(initialScan.unresolvedByCase, {})
  assert.deepEqual(initialScan.corrupt, [])

  // Write intent is persisted before any external write, with bounded refs only.
  const intentRef = { kind: 'write', ref: 'op-1', digest: 'a'.repeat(64) }
  const intent = await acceptance.recordWriteIntent(round1.requestId, {
    operation: 'workflow_assistance_action.decision_routing',
    key: 'publication-key-1',
    ref: intentRef,
  })
  assert.equal(intent.ok, true)
  assert.equal(intent.record.state, OWNER_FOLLOWUP_STATES.WRITE_INTENT)
  assert.equal(intent.record.step, OWNER_FOLLOWUP_STEPS.WRITE_INTENT)
  assert.deepEqual(intent.record.writeIntent, {
    operation: 'workflow_assistance_action.decision_routing',
    key: 'publication-key-1',
    ref: intentRef,
    recordedAtMs: clock(),
  })
  assert.equal(intent.record.resultRef, null)
  const persistedIntent = await new OwnerFollowupAcceptanceStore({ dir }).readRecord(round1.requestId)
  assert.deepEqual(persistedIntent.record.writeIntent, intent.record.writeIntent)

  // Startup recovery sees the unresolved intent; same-case later rounds are blocked.
  const restarted = makeAcceptance({ dir, clock }).acceptance
  const scanAfterIntent = await restarted.scanRecovery()
  assert.equal(scanAfterIntent.ok, true)
  assert.deepEqual(scanAfterIntent.acceptedUnwritten.map((record) => record.requestId).sort(), [
    round2.requestId, round3.requestId, otherCase.requestId,
  ].sort())
  assert.deepEqual(scanAfterIntent.unresolvedWriteIntents.map((record) => record.requestId), [round1.requestId])
  assert.deepEqual(
    scanAfterIntent.unresolvedByCase[CASE_ID].map((record) => record.requestId),
    [round1.requestId],
  )
  const caseIntents = await restarted.findUnresolvedCaseIntents(CASE_ID)
  assert.equal(caseIntents.ok, true)
  assert.deepEqual(caseIntents.intents.map((record) => record.requestId), [round1.requestId])
  assert.deepEqual((await restarted.findUnresolvedCaseIntents(CASE_ID_2)).intents, [])
  assert.equal((await restarted.findUnresolvedCaseIntents('bad')).code, 'invalid_arguments')

  const duplicateIntent = await restarted.recordWriteIntent(round1.requestId, { operation: 'resolve' })
  assert.equal(duplicateIntent.ok, false)
  assert.equal(duplicateIntent.conflict, true)
  assert.equal(duplicateIntent.code, 'write_intent_pending')

  const crossRound = await restarted.recordWriteIntent(round2.requestId, { operation: 'resolve' })
  assert.equal(crossRound.ok, false)
  assert.equal(crossRound.conflict, true)
  assert.equal(crossRound.code, 'case_pending_intent')
  assert.equal((await restarted.store.readRecord(round2.requestId)).record.state, OWNER_FOLLOWUP_STATES.ACCEPTED)

  const noIntentResult = await restarted.recordResult(round2.requestId, {
    outcome: 'COMMITTED',
    ref: { kind: 'receipt', ref: 'r-1' },
  })
  assert.equal(noIntentResult.ok, false)
  assert.equal(noIntentResult.conflict, true)
  assert.equal(noIntentResult.code, 'record_state_invalid')

  // COMMITTED requires a verifiable result reference.
  const missingRef = await restarted.recordResult(round1.requestId, { outcome: 'COMMITTED' })
  assert.equal(missingRef.ok, false)
  assert.equal(missingRef.code, 'invalid_arguments')
  const committed = await restarted.recordResult(round1.requestId, {
    outcome: 'COMMITTED',
    ref: { kind: 'receipt', ref: 'r-commit-1', digest: 'b'.repeat(64) },
  })
  assert.equal(committed.ok, true)
  assert.equal(committed.record.state, OWNER_FOLLOWUP_STATES.COMPLETED)
  assert.equal(committed.record.step, OWNER_FOLLOWUP_STEPS.WRITE_COMMITTED)
  assert.equal(committed.record.resultRef.outcome, 'COMMITTED')
  assert.equal(committed.record.resultRef.recordedAtMs, clock())
  assert.equal(committed.record.writeIntent.operation, 'workflow_assistance_action.decision_routing')

  // Completed records are terminal and no longer block the next same-case round.
  const scanAfterCommit = await restarted.scanRecovery()
  assert.deepEqual(scanAfterCommit.unresolvedWriteIntents, [])
  assert.deepEqual(scanAfterCommit.unresolvedByCase, {})
  const terminalIntent = await restarted.recordWriteIntent(round1.requestId, { operation: 'resolve' })
  assert.equal(terminalIntent.ok, false)
  assert.equal(terminalIntent.conflict, true)
  assert.equal(terminalIntent.code, 'record_terminal')

  const round2Intent = await restarted.recordWriteIntent(round2.requestId, { operation: 'resolve', key: 'k-2' })
  assert.equal(round2Intent.ok, true, JSON.stringify(round2Intent))
  assert.equal(round2Intent.record.state, OWNER_FOLLOWUP_STATES.WRITE_INTENT)

  // UNKNOWN result is reconciled only from verified readback; never retried blindly.
  clock.advance()
  const unknown = await restarted.recordResult(round2.requestId, {
    outcome: 'UNKNOWN',
    code: 'outcome_unknown',
    ref: 'lost-receipt',
  })
  assert.equal(unknown.ok, true)
  assert.equal(unknown.record.state, OWNER_FOLLOWUP_STATES.UNKNOWN)
  assert.equal(unknown.record.step, OWNER_FOLLOWUP_STEPS.WRITE_UNKNOWN)
  assert.equal(unknown.record.resultRef.outcome, 'UNKNOWN')
  const frozen = await restarted.recordResult(round2.requestId, {
    outcome: 'FAILED',
    code: 'x',
  })
  assert.equal(frozen.ok, false)
  assert.equal(frozen.conflict, true)
  assert.equal(frozen.code, 'record_result_frozen')
  assert.equal((await restarted.recordWriteIntent(round2.requestId, { operation: 'resolve' })).code, 'write_intent_pending')

  clock.advance()
  const reconciled = await restarted.recordReconciliation(round2.requestId, {
    outcome: 'COMMITTED',
    ref: { kind: 'readback', ref: 'rb-1', digest: 'c'.repeat(64) },
  })
  assert.equal(reconciled.ok, true)
  assert.equal(reconciled.record.state, OWNER_FOLLOWUP_STATES.COMPLETED)
  assert.equal(reconciled.record.step, OWNER_FOLLOWUP_STEPS.WRITE_RECONCILED)
  const reconciledAgain = await restarted.recordReconciliation(round2.requestId, {
    outcome: 'UNKNOWN',
    code: 'still_unknown',
  })
  assert.equal(reconciledAgain.ok, false)
  assert.equal(reconciledAgain.conflict, true)
  assert.equal(reconciledAgain.code, 'record_not_reconcilable')
  const invalidReconcile = await restarted.recordReconciliation(round3.requestId, {
    outcome: 'FAILED',
    code: 'x',
  })
  assert.equal(invalidReconcile.ok, false)
  assert.equal(invalidReconcile.code, 'invalid_arguments')

  // FAILED is terminal and retains the intent; it also clears cross-round blocking.
  const round3Intent = await restarted.recordWriteIntent(round3.requestId, { operation: 'resolve' })
  assert.equal(round3Intent.ok, true)
  const failed = await restarted.recordResult(round3.requestId, {
    outcome: 'FAILED',
    code: 'decision_routing_guard_failed',
  })
  assert.equal(failed.ok, true)
  assert.equal(failed.record.state, OWNER_FOLLOWUP_STATES.FAILED)
  assert.equal(failed.record.step, OWNER_FOLLOWUP_STEPS.WRITE_FAILED)
  assert.equal((await restarted.scanRecovery()).unresolvedWriteIntents.length, 0)
  assert.equal((await restarted.recordWriteIntent(round3.requestId, { operation: 'resolve' })).code, 'record_terminal')

  // Simulated crash during write: only the persisted intent exists after restart;
  // no automatic clearing, and the same-case intent is reported for reconciliation.
  const crashIntent = await restarted.recordWriteIntent(otherCase.requestId, {
    operation: 'workflow_assistance_action.custody',
    key: 'custody-req-1',
  })
  assert.equal(crashIntent.ok, true)
  const afterCrash = makeAcceptance({ dir, clock }).acceptance
  const crashScan = await afterCrash.scanRecovery()
  assert.deepEqual(crashScan.unresolvedWriteIntents.map((record) => record.requestId), [otherCase.requestId])
  assert.deepEqual(
    crashScan.unresolvedByCase[CASE_ID_2].map((record) => record.requestId),
    [otherCase.requestId],
  )
  const unknownAfterCrash = await afterCrash.recordResult(otherCase.requestId, {
    outcome: 'UNKNOWN',
    code: 'timeout',
  })
  assert.equal(unknownAfterCrash.record.state, OWNER_FOLLOWUP_STATES.UNKNOWN)
  assert.equal((await afterCrash.scanRecovery()).unresolvedWriteIntents.length, 1)
  assert.equal((await afterCrash.recordReconciliation(otherCase.requestId, {
    outcome: 'UNKNOWN',
    code: 'readback_inconclusive',
  })).record.state, OWNER_FOLLOWUP_STATES.UNKNOWN)
})

test('CTR-OF-005: startup scan retains corrupt/empty/renamed records for review and blocks writes', async (t) => {
  const dir = makeTempDir(t)
  const { acceptance, store } = makeAcceptance({ dir })
  const accepted = await acceptance.accept(inputFor())
  assert.equal(accepted.ok, true)
  const missing = inputFor({ ...PACKET, round: 2 })
  const corruptPath = store.recordPath(missing.requestId)
  writeFileSync(corruptPath, '', { mode: 0o600 })
  chmodSync(corruptPath, 0o600)

  const scan = await acceptance.scanRecovery()
  assert.equal(scan.ok, true)
  assert.equal(scan.acceptedUnwritten.length, 1)
  assert.equal(scan.acceptedUnwritten[0].requestId, inputFor().requestId)
  assert.equal(scan.corrupt.length, 1)
  assert.equal(scan.corrupt[0].code, 'record_unverifiable')
  assert.match(scan.corrupt[0].file, /^record-[0-9a-f]{64}\.json$/)
  assert.equal(readFileSync(corruptPath, 'utf8'), '')

  // Any unverifiable retained record blocks new write intents for review.
  const blocked = await acceptance.recordWriteIntent(inputFor().requestId, { operation: 'resolve' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'storage_unverifiable')
  assert.equal(
    (await acceptance.recordWriteIntent(missing.requestId, { operation: 'resolve' })).code,
    'storage_unverifiable',
  )

  // Record file renamed to a valid-looking but wrong request-key path is unverifiable.
  const renamedDir = makeTempDir(t)
  const renamedEnv = makeAcceptance({ dir: renamedDir })
  const renamedAccepted = await renamedEnv.acceptance.accept(inputFor())
  assert.equal(renamedAccepted.ok, true)
  const originalPath = renamedEnv.store.recordPath(inputFor().requestId)
  const wrongPath = join(renamedDir, `record-${'0'.repeat(64)}.json`)
  renameSync(originalPath, wrongPath)
  const renamedScan = await renamedEnv.acceptance.scanRecovery()
  assert.equal(renamedScan.ok, true)
  assert.deepEqual(renamedScan.acceptedUnwritten, [])
  assert.equal(renamedScan.corrupt.length, 1)
  assert.equal(renamedScan.corrupt[0].file, `record-${'0'.repeat(64)}.json`)
  assert.equal((await renamedEnv.store.readRecord(inputFor().requestId)).code, 'not_found')

  // Tampered state/step/writeIntent combinations fail the versioned schema.
  const tamperedDir = makeTempDir(t)
  const tamperedEnv = makeAcceptance({ dir: tamperedDir })
  assert.equal((await tamperedEnv.acceptance.accept(inputFor())).ok, true)
  const tamperedPath = tamperedEnv.store.recordPath(inputFor().requestId)
  const tampered = JSON.parse(readFileSync(tamperedPath, 'utf8'))
  tampered.state = OWNER_FOLLOWUP_STATES.WRITE_INTENT
  tampered.step = OWNER_FOLLOWUP_STEPS.WRITE_INTENT
  tampered.writeIntent = null
  writeFileSync(tamperedPath, `${JSON.stringify(tampered)}\n`, { mode: 0o600 })
  chmodSync(tamperedPath, 0o600)
  const tamperedScan = await tamperedEnv.acceptance.scanRecovery()
  assert.equal(tamperedScan.corrupt.length, 1)
  assert.deepEqual(tamperedScan.acceptedUnwritten, [])
})

test('CTR-OF-005: durable records reject and omit credentials, private bodies and raw model output', async (t) => {
  const dir = makeTempDir(t)
  const { acceptance, store } = makeAcceptance({ dir })
  const input = inputFor()

  const accepted = await acceptance.accept({
    ...input,
    credentials: { token: SECRET },
    authorization: `Bearer ${SECRET}`,
    body: SECRET,
    message: SECRET,
    prompt: SECRET,
    modelOutput: SECRET,
    content: SECRET,
  })
  assert.equal(accepted.ok, true)
  const path = store.recordPath(input.requestId)
  const raw = readFileSync(path, 'utf8')
  assert.equal(raw.includes(SECRET), false)
  const record = JSON.parse(raw)
  const forbidden = new Set([
    'token', 'accessToken', 'refreshToken', 'credential', 'credentials', 'password',
    'secret', 'authorization', 'cookie', 'apiKey', 'body', 'message', 'prompt',
    'output', 'content', 'text', 'payload',
  ])
  const visit = (value) => {
    if (Array.isArray(value)) return value.forEach(visit)
    if (value !== null && typeof value === 'object') {
      for (const [key, nested] of Object.entries(value)) {
        assert.equal(forbidden.has(key), false, `forbidden key persisted: ${key}`)
        visit(nested)
      }
    }
  }
  visit(record)

  // Closed packet / target / service reject private fields instead of storing them.
  const secretPacket = await acceptance.accept({
    ...input,
    packet: { ...PACKET, message: SECRET },
  })
  assert.equal(secretPacket.status, 400)
  const secretService = await store.accept({
    packet: PACKET,
    requestId: input.requestId,
    requestDigest: input.requestDigest,
    target: { ownerPrincipalId: OWNER_PRINCIPAL, agentId: OWNER_AGENT },
    service: { ...SERVICE, secret: SECRET },
  })
  assert.equal(secretService.code, 'invalid_arguments')

  // Bounded opaque refs only: forbidden keys, free text, secrets and overlong tokens are rejected.
  const before = readFileSync(path, 'utf8')
  const badIntents = [
    { operation: 'resolve', body: SECRET },
    { operation: 'resolve with spaces' },
    { operation: 'resolve', key: `Bearer ${SECRET}` },
    { operation: 'resolve', ref: `Bearer ${SECRET}` },
    { operation: 'resolve', ref: { kind: 'write', ref: 'ok', message: SECRET } },
    { operation: 'resolve', ref: { kind: 'write', ref: 'ok', digest: 'not-a-sha' } },
    { operation: 'resolve', ref: { kind: 'write', ref: 'x'.repeat(129) } },
    { operation: 'resolve', token: SECRET },
  ]
  for (const spec of badIntents) {
    const outcome = await store.recordWriteIntent(input.requestId, spec)
    assert.equal(outcome.ok, false, JSON.stringify(spec))
    assert.equal(outcome.code, 'invalid_arguments')
  }
  const badResults = [
    { outcome: 'COMMITTED' },
    { outcome: 'COMMITTED', ref: { kind: 'receipt', ref: 'ok', body: SECRET } },
    { outcome: 'COMMITTED', code: 'Upper', ref: 'ok' },
    { outcome: 'SUCCESS', ref: 'ok' },
    { outcome: 'COMMITTED', ref: 'ok', payload: SECRET },
    { outcome: 'COMMITTED', ref: `private body ${SECRET}` },
  ]
  // A write intent is required before result validation reaches storage; use a fresh packet after intent.
  assert.equal((await store.recordWriteIntent(input.requestId, { operation: 'resolve', key: 'k-1' })).ok, true)
  for (const spec of badResults) {
    const outcome = await store.recordResult(input.requestId, spec)
    assert.equal(outcome.ok, false, JSON.stringify(spec))
    assert.equal(outcome.code, 'invalid_arguments')
  }
  const badFailures = [
    { code: 'x', message: SECRET },
    { code: 'x', detail: SECRET },
    { code: 'has space' },
    { code: 'x', ref: `Bearer ${SECRET}` },
    { code: 'x', token: SECRET },
  ]
  for (const spec of badFailures) {
    const outcome = await store.recordFailure(input.requestId, spec)
    assert.equal(outcome.ok, false, JSON.stringify(spec))
    assert.equal(outcome.code, 'invalid_arguments')
  }
  const after = readFileSync(path, 'utf8')
  assert.notEqual(after, before, 'valid intent above updated the record')
  assert.equal(after.includes(SECRET), false)
  const failure = await store.recordFailure(input.requestId, {
    code: 'authority_unavailable',
    step: 'AUTHORITY_CHECK',
    ref: { kind: 'check', ref: 'opaque-ref-1' },
  })
  assert.equal(failure.ok, true)
  assert.equal(readFileSync(path, 'utf8').includes(SECRET), false)
})

test('CTR-OF-005: restricted endpoint ACKs 200 only after durable acceptance and maps conflict/authority/storage failures', async (t) => {
  const dir = makeTempDir(t)
  const bindings = [makeBinding()]
  const clock = createClock()
  const { acceptance, store } = makeAcceptance({ dir, bindings, clock })
  const verifier = {
    verify: async (token) => {
      assert.equal(token, 'svc-token')
      return {
        principalId: SVC_PRINCIPAL,
        principalType: 'service',
        clientId: SERVICE_CLIENT_ID,
        scopes: new Set(['workflow.execute']),
      }
    },
  }
  const invoke = async (packet) => {
    const req = Readable.from([Buffer.from(JSON.stringify(packet))])
    req.method = 'POST'
    req.headers = { authorization: 'Bearer svc-token' }
    return handleOwnerAssistanceFollowupRequest({
      req,
      url: new URL(OWNER_ASSISTANCE_FOLLOWUP_PATH, 'http://127.0.0.1'),
      verifier,
      config: CONFIG,
      accept: acceptance,
    })
  }

  const first = await invoke(PACKET)
  assert.equal(first.status, 200)
  assert.deepEqual(first.body, { ok: true, requestId: inputFor().requestId })
  const recordPath = store.recordPath(inputFor().requestId)
  assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).state, OWNER_FOLLOWUP_STATES.ACCEPTED)

  const duplicate = await invoke(PACKET)
  assert.equal(duplicate.status, 200)
  assert.deepEqual(duplicate.body, { ok: true, requestId: inputFor().requestId })

  clock.advance()
  const conflict = await invoke({ ...PACKET, reason: 'OWNER_CHANGED' })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'owner_followup_conflict')

  bindings[0] = makeBinding({ enabled: false })
  const round2 = { ...PACKET, round: 2 }
  const disabled = await invoke(round2)
  assert.equal(disabled.status, 403)
  assert.equal(disabled.body.error.code, 'owner_channel_disabled')
  assert.equal((await store.readRecord(inputFor(round2).requestId)).code, 'not_found')

  bindings[0] = makeBinding()
  const round3 = inputFor({ ...PACKET, round: 3 })
  const corruptPath = store.recordPath(round3.requestId)
  writeFileSync(corruptPath, '', { mode: 0o600 })
  chmodSync(corruptPath, 0o600)
  const storage = await invoke(round3.packet)
  assert.equal(storage.status, 503)
  assert.equal(storage.body.error.code, 'storage_error')
  assert.equal(readFileSync(corruptPath, 'utf8'), '')

  const secretRejected = await invoke({ ...PACKET, message: SECRET })
  assert.equal(secretRejected.status, 400)
  assert.equal(JSON.stringify(secretRejected.body).includes(SECRET), false)
})
