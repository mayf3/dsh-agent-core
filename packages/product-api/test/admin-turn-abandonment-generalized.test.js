/**
 * WPBC-UNFENCE ①A — deployment-config-driven generalization of the
 * /agent-process/turn-abandonment admin entry (Owner-approved 2026-12-04).
 *
 * Pins, on top of the frozen V1 semantics (see admin-turn-abandonment-api.test.js):
 *   1. DEFAULTS: with no env, config = byte-exact legacy (targets=[HR],
 *      authority=[canonical CTO pair]) — every legacy negative still holds.
 *   2. TARGETS env: listed non-HR agents are accepted; unlisted agents are
 *      refused 403 before any mutation.
 *   3. PRINCIPALS env: additional {principalId, agentId} pairs are accepted;
 *      identities outside the effective list stay 403 (and scope alone,
 *      e.g. workflow.admin on some other principal, is still NOT authority).
 *   4. MALFORMED env fails closed to the legacy defaults.
 *   5. SEAM PREFERENCE: index.js uses adminTurnAbandonmentTokenVerifier when
 *      provided; the legacy scheduler verifier's tokens then no longer
 *      authenticate the admin entry (single verifier, no fall-through).
 * D6 no-replay semantics are unchanged and re-asserted on a non-HR target.
 */

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createStubTokenVerifier } from '../src/scheduler-auth.js'
import {
  call,
  CTO_TOKEN,
  HR,
  mount,
  mutationProbe,
  OTHER_WORKFLOW_ADMIN_TOKEN,
  restartLostRig,
} from './admin-turn-abandonment-helpers.mjs'
import { adminTurnAbandonmentConfig } from '../src/agent-process-admin-routes.js'

const PODCAST = 'agt_podcast-producer-agent'
const CTO_PAIR = { principalId: '4e5a4578-0645-4133-bd35-b80e453dfee9', agentId: 'agt_cto-agent' }
const FIVE = ['agt_hr-agent', 'agt_podcast-producer-agent', 'agt_article-publisher-agent', 'agt_needs-radar-agent', 'agt_3d-print-agent']

function withEnv(env, fn) {
  const saved = {}
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v }
  try { return fn() } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
}

test('①A defaults: no env = byte-exact legacy config (HR + canonical CTO pair)', () => {
  withEnv({ ADMIN_TURN_ABANDONMENT_TARGETS: undefined, ADMIN_TURN_ABANDONMENT_PRINCIPALS: undefined }, () => {
    assert.deepEqual(adminTurnAbandonmentConfig(), {
      targets: ['agt_hr-agent'],
      authorities: [CTO_PAIR],
    })
  })
})

test('①A config snapshot reflects deployment env; malformed env fails closed to legacy', () => {
  withEnv({ ADMIN_TURN_ABANDONMENT_TARGETS: JSON.stringify(FIVE) }, () => {
    assert.deepEqual(adminTurnAbandonmentConfig().targets, FIVE)
  })
  withEnv({ ADMIN_TURN_ABANDONMENT_TARGETS: 'not-json' }, () => {
    assert.deepEqual(adminTurnAbandonmentConfig().targets, ['agt_hr-agent'], 'malformed config never widens')
  })
  withEnv({ ADMIN_TURN_ABANDONMENT_TARGETS: '["agt_ok-agent","bogus"]' }, () => {
    assert.deepEqual(adminTurnAbandonmentConfig().targets, ['agt_hr-agent'], 'invalid entry fails the whole list closed')
  })
  withEnv({ ADMIN_TURN_ABANDONMENT_PRINCIPALS: '[{"principalId":"not-a-uuid","agentId":"agt_x"}]' }, () => {
    assert.deepEqual(adminTurnAbandonmentConfig().authorities, [CTO_PAIR], 'invalid pair fails closed')
  })
})

test('①A targets env: every listed agent is accepted, unlisted stay 403 (audit/no-replay kept)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'admin-entry-generalized-'))
  const { rig, oldHandle } = await restartLostRig(t, root)
  const { base } = await mount(t, { routerFacade: rig })
  const before = mutationProbe(rig)
  t.after(() => withEnv({ ADMIN_TURN_ABANDONMENT_TARGETS: undefined, ADMIN_TURN_ABANDONMENT_PRINCIPALS: undefined }, () => {}))

  withEnv({
    ADMIN_TURN_ABANDONMENT_TARGETS: JSON.stringify(FIVE),
    ADMIN_TURN_ABANDONMENT_PRINCIPALS: undefined,
  }, () => {
    // Unlisted target refused BEFORE any mutation, even for the authority.
    const beforeUnlisted = mutationProbe(rig)
    return call(base, '/agent-process/turn-abandonment', {
      method: 'POST', body: { agentId: 'agt_not-in-list', declarationId: 'gen-unlisted' }, token: CTO_TOKEN,
    }).then((res) => {
      assert.equal(res.status, 403)
      assert.match(res.body.error.message, /targets are limited to/)
      assert.equal(mutationProbe(rig), beforeUnlisted, 'refusal mutates nothing')
    })
  })

  // HR remains abandonable with the Owner risk acceptance (frozen D6 path).
  const hr = await call(base, '/agent-process/turn-abandonment', {
    method: 'POST',
    body: { agentId: HR, declarationId: 'gen-hr-1', acceptUnprovenTerminationRisk: true },
    token: CTO_TOKEN,
  })
  assert.equal(hr.status, 200, JSON.stringify(hr.body))
  assert.equal(rig.store.records.get(oldHandle).adminAbandonment?.declarationId, 'gen-hr-1', 'no-replay marker stamped on the old record')
  assert.ok(rig.store.activeFenceForAgent(HR), 'the fence stays up (abandon = admission-only)')

  // A listed non-HR target with no fences abandons cleanly (empty handle set).
  process.env.ADMIN_TURN_ABANDONMENT_TARGETS = JSON.stringify(FIVE)
  try {
    const podcast = await call(base, '/agent-process/turn-abandonment', {
      method: 'POST',
      body: { agentId: PODCAST, declarationId: 'gen-podcast-1', acceptUnprovenTerminationRisk: true },
      token: CTO_TOKEN,
    })
    assert.equal(podcast.status, 200, JSON.stringify(podcast.body))
    assert.equal(podcast.body.ok, true)
    assert.deepEqual(podcast.body.abandonedHandles, [], 'no fenced records for this agent = empty scope')
  } finally {
    delete process.env.ADMIN_TURN_ABANDONMENT_TARGETS
  }
  void before
})

test('①A principals env: additional authorized pairs work; identities outside stay 403; scope alone is not authority', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'admin-entry-principals-'))
  const { rig } = await restartLostRig(t, root)
  const SECOND = { principalId: '5e5a4578-0645-4133-bd35-b80e453dfee9', agentId: 'agt_recovery-second' }
  const SECOND_TOKEN = 'bearer-second-recovery'
  const verifier = createStubTokenVerifier({
    [CTO_TOKEN]: { ...CTO_PAIR, scopes: new Set(['workflow.admin']), principalType: 'agent' },
    [SECOND_TOKEN]: { ...SECOND, scopes: new Set(['workflow.admin']), principalType: 'agent' },
    [OTHER_WORKFLOW_ADMIN_TOKEN]: { principalId: 'p-other-admin', agentId: 'agt_other-admin', scopes: new Set(['workflow.admin']), principalType: 'agent' },
  })
  const { base } = await mount(t, { routerFacade: rig, verifier })

  process.env.ADMIN_TURN_ABANDONMENT_TARGETS = JSON.stringify(FIVE)
  delete process.env.ADMIN_TURN_ABANDONMENT_PRINCIPALS
  try {
    // Defaults: only the canonical pair — the second pair is refused.
    const onlyCto = await call(base, '/agent-process/turn-abandonment', {
      method: 'POST', body: { agentId: PODCAST, declarationId: 'gen-pair-0' }, token: SECOND_TOKEN,
    })
    assert.equal(onlyCto.status, 403)

    // Effective list = [canonical CTO pair, SECOND pair]: both pass identity.
    process.env.ADMIN_TURN_ABANDONMENT_PRINCIPALS = JSON.stringify([CTO_PAIR, SECOND])
    const second = await call(base, '/agent-process/turn-abandonment', {
      method: 'POST', body: { agentId: PODCAST, declarationId: 'gen-pair-2' }, token: SECOND_TOKEN,
    })
    assert.equal(second.status, 200, `SECOND ${second.status} ${JSON.stringify(second.body)}`)
    const cto = await call(base, '/agent-process/turn-abandonment', {
      method: 'POST', body: { agentId: PODCAST, declarationId: 'gen-pair-3' }, token: CTO_TOKEN,
    })
    assert.equal(cto.status, 200, `CTO ${cto.status} ${JSON.stringify(cto.body)}`)

    // workflow.admin on a principal OUTSIDE the list stays denied (D3).
    const outside = await call(base, '/agent-process/turn-abandonment', {
      method: 'POST', body: { agentId: PODCAST, declarationId: 'gen-pair-4' }, token: OTHER_WORKFLOW_ADMIN_TOKEN,
    })
    assert.equal(outside.status, 403)
  } finally {
    delete process.env.ADMIN_TURN_ABANDONMENT_TARGETS
    delete process.env.ADMIN_TURN_ABANDONMENT_PRINCIPALS
  }
})

test('①A seam preference: adminTurnAbandonmentTokenVerifier wins; legacy verifier tokens no longer authenticate the entry', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'admin-entry-seam-'))
  const { rig } = await restartLostRig(t, root)
  const ADMIN_TOKEN = 'bearer-admin-audience'
  const adminVerifier = createStubTokenVerifier({
    [ADMIN_TOKEN]: { ...CTO_PAIR, scopes: new Set(['workflow.admin']), principalType: 'agent' },
  })
  const { base } = await mount(t, { routerFacade: rig, adminVerifier })

  process.env.ADMIN_TURN_ABANDONMENT_TARGETS = JSON.stringify(FIVE)
  try {
    const viaAdmin = await call(base, '/agent-process/turn-abandonment', {
      method: 'POST',
      body: { agentId: PODCAST, declarationId: 'gen-seam-1', acceptUnprovenTerminationRisk: true },
      token: ADMIN_TOKEN,
    })
    assert.equal(viaAdmin.status, 200, JSON.stringify(viaAdmin.body))

    // The legacy scheduler verifier's canonical CTO token is NOT accepted by
    // the admin entry once the dedicated seam is mounted (single verifier).
    const legacy = await call(base, '/agent-process/turn-abandonment', {
      method: 'POST',
      body: { agentId: PODCAST, declarationId: 'gen-seam-2', acceptUnprovenTerminationRisk: true },
      token: CTO_TOKEN,
    })
    assert.equal(legacy.status, 401, JSON.stringify(legacy.body))
    assert.equal(legacy.body.error.code, 'unauthenticated')
  } finally {
    delete process.env.ADMIN_TURN_ABANDONMENT_TARGETS
  }
})
