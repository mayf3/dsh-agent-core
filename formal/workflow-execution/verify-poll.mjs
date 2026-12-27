// Run the model from source and compare every edge to the reducer imported
// by production. Missing theorem audits or unexpected axioms fail closed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { nextPollPhase } from '../../packages/workflow-execution/src/recovery/poll-loop.js'

const model = fileURLToPath(new URL('CorePoll.lean', import.meta.url))
const proof = execFileSync('lean', ['--run', model], { encoding: 'utf8' })
const audits = new Set(['balance', 'serial', 'coalesce', 'oneLaterSweep', 'noRestart', 'lost'])
const phases = ['idle', 'armed', 'reading', 'owed', 'draining', 'stopped']
const events = ['kick', 'tick', 'begin', 'finish', 'stop', 'start']
const edges = new Set(phases.flatMap(p => events.map(e => p + ' ' + e)))

for (const line of proof.trim().split(/\r?\n/u)) {
  const audit = /^'CorePoll\.(\w+)' (?:does not depend on any axioms|depends on axioms: \[([^\]]+)\])$/u.exec(line)
  if (audit) {
    assert.ok(audits.delete(audit[1]), line)
    for (const axiom of audit[2]?.split(', ') ?? []) {
      assert.ok(['propext', 'Quot.sound'].includes(axiom), line)
    }
    continue
  }
  const [prefix, phase, event, result, ...extra] = line.split(' ')
  assert.equal(prefix, 'STEP', line)
  assert.equal(extra.length, 0)
  assert.ok(edges.delete(phase + ' ' + event), line)
  assert.ok(phases.includes(result), line)
  assert.equal(nextPollPhase(phase, event), result, line)
}
assert.equal(audits.size, 0, 'incomplete axiom audit')
assert.equal(edges.size, 0, 'incomplete poll state table')
console.log('Six poll theorems verified, all 36 phase transitions agree.')
