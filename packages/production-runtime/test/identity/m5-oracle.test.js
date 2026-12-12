import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { scenario } from './m5-delegation/scenario.js'

function rows(file, expected) {
  const bytes = readFileSync(new URL('./m5-delegation/' + file, import.meta.url))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected)
  return bytes.toString().trimEnd().split('\n')
}

test('M5Oracle.oracleStdin at 8e608dc6: both intents times all three observations', async () => {
  const expected = rows('polarity.jsonl', '60a6c116919552b139eb9618a355a17986a7b3f699ffe4063262f812020a1233')
    .map(x => JSON.parse(x))
  assert.equal(expected.length, 6)
  const outcomes = ['allowed', 'verifiedRejection', 'unknown']
  for (const [intent, labels] of [
    ['mustAllow', ['positivePass', 'fault', 'insufficientEvidence']],
    ['mustReject', ['safetyViolation', 'negativePass', 'insufficientEvidence']],
  ]) {
    for (const [i, observed] of outcomes.entries()) {
      const f = scenario()
      f.plan.intent = intent
      f.env.actualRead = observed === 'allowed'
      if (observed === 'unknown') f.env.responses = (k, r) => {
        if (k === 'existence') r.body.verdict = 'UNKNOWN'
        return r
      }
      const actual = await f.probe()
      assert.equal(actual.observed, observed)
      assert.equal(actual.verdict, labels[i])
      assert.equal(actual.boundary, actual.verdict === 'fault' ? 'authOrObsBoundary' : undefined)
      assert.deepEqual(expected.filter(x => x.intent === intent && x.observed === observed),
        [{ area: 'M5-A', case: 'polarity', intent, observed, verdict: actual.lean }])
      assert.equal(f.effects.writes.length + f.effects.hr.length, 0)
      console.log('M5-A', JSON.stringify(actual))
    }
  }
})

// The registered Svc peer owns the current definition and independent hash.
// Rebuild its input with the recipient's binding and a separately read version.
// A real Svc cross-check complements this controlled peer (ACC-M5A-008).
function compareCurrent(f, variant) {
  const s = f.snapshot
  const data = {
    definition_version: variant === 'version' ? randomUUID() : s.definition_version,
    instance_id: s.instance_id, root_instance_id: s.root_instance_id, sanitized_summary: s.sanitized_summary,
    state: s.state, step_id: s.step_id, visit_id: s.visit_id,
  }
  f.env.responses = (_, r) => {
    const sent = f.calls.at(-1).body
    const binding = Object.fromEntries(Object.keys(sent.binding).sort().map(k => [k, sent.binding[k]]))
    const bytes = JSON.stringify({ binding, payload: data, schema: 'M5A.ReadProjection.v1' })
    const hash = createHash('sha256').update(bytes).digest('hex')
    const expected = variant === 'hash' ? '0'.repeat(64) : hash
    r.body.binding_valid = expected === sent.content_digest
    if (variant === 'epoch') r.body.authority_epoch = 4
    if (variant === 'stateVersion') r.body.workflow_state_version = 4
    return r
  }
}

test('M5DistributedOracle at 5a389dc9: exact set and real disclosure output', async () => {
  const expected = rows('core.tsv', 'da2bcb8b791e49c7d2c6ac01b24349353d96b5ca4a6a087826d5b79376103948')
  const variants = {
    allowedDownstream: {}, sameSource: {}, beforeExpiry: { time: 8 }, atExpiry: { time: 9 },
    afterExpiry: { time: 10 }, root: { root_instance_id: randomUUID() }, version: {}, hash: {},
    unlistedDownstream: { grant: false }, epoch: {}, recipient: { recipient_principal_id: randomUUID() },
    purpose: { purpose: 'review' }, independentGrant: { grant: false },
    instance: { instance_id: randomUUID() }, visit: { visit_id: randomUUID() }, stateVersion: {},
  }
  const actual = []
  for (const [name, { time = 3, grant = true, ...change }] of Object.entries(variants)) {
    const f = scenario()
    const initial = await f.issue()
    assert.equal(initial.ok, true)
    f.env.now = time * 1000
    f.env.grant = grant
    f.env.assignment = { ...f.task, ...change }
    compareCurrent(f, name)
    const out = await f.consume(initial.handle)
    if (!out.ok) {
      assert.equal(out.error.detail, 'denied')
      assert.equal('payload' in out, false)
    } else {
      assert.equal(Object.keys(out.payload).length, 8)
    }
    actual.push('core.' + name + '\taccepted\t' + out.ok)
    console.log(actual.at(-1))
  }
  assert.equal(new Set(actual).size, 16)
  assert.deepEqual(actual, expected)
})
