import assert from 'node:assert/strict'
import test from 'node:test'
import { ExecutionLedger } from '../../../../src/ledger.js'
import { readbackIdentity } from '../../../../src/recovery/readback-ledger.js'
import { handoffSource } from '../../../../src/recovery/review.js'
import { restartOrigin, replaysOrigin } from '../../../../src/recovery/restart/origin.js'
import { T0, VISIT, runEnded } from '../../fixture.js'
import { original } from '../exhausted-turn.mjs'

for (const type of ['ended', 'review']) {
  test('fresh replay retains only a proved ' + type + ' origin across subsequent unavailable and newer reads', async t => {
    const { fx, attempt } = await original(t, type)
    const fresh = async () => (await new ExecutionLedger({ dir: fx.dir }).snapshotFresh())[0]
    let ms = T0 + 101
    async function record(result, reason, version) {
      const current = await fresh()
      const observedAtMs = ++ms
      const row = await new ExecutionLedger({ dir: fx.dir, clock: () => ms }).recordReadback({
        ...readbackIdentity(current), category: type === 'review' ? 'settlement' : 'version',
        result, reason, failures: result === 'unavailable' ? 1 : 0, observedAtMs, retryDelayMs: 1,
        ...(version && { observationBaseline: { kind: 'late_current_read', observedAtMs, version,
          source: 'target_agent_instance_detail' } }),
      })
      assert.equal(row.committed, true)
    }
    if (type === 'ended') {
      await runEnded(fx.writer, attempt)
    } else {
      assert.equal(restartOrigin(await fresh()), undefined)
      await record('unavailable', 'instance_detail_unavailable')
      assert.equal(restartOrigin(await fresh()), undefined)
      await record('still_current', 'unfinished_visit_recheck', 7)
    }
    const origin = await fresh()
    assert.equal(handoffSource(origin), type === 'ended' ? 'ended' : 'readDebt')
    await record('unavailable', 'instance_detail_unavailable')
    await record('still_current', 'unfinished_visit_recheck', 8)
    const later = await fresh()
    assert.ok(replaysOrigin(later, origin))
    assert.equal(handoffSource(later), undefined, 'no new command permission')
    assert.equal(restartOrigin(later).readback?.revision, origin.readback?.revision)
    await record('closed', 'node_visit_no_longer_current')
    assert.equal(restartOrigin(await fresh()), undefined)
  })
}
