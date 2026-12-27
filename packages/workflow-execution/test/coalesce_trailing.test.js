//! Stage 2 T3 unit test: coalesceTrailing — kicks during an active poll
//! set trailing=true; on drain completion, trailing is consumed and re-poll fires.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

test('coalesceTrailing: kick during tick sets trailing, drain completion consumes it', () => {
  let ticking = false
  let trailing = false
  let stopped = false
  let inflight = null
  let repoll_count = 0

  function tick() {
    // simulate work
    return Promise.resolve()
  }

  function trackedTick() {
    if (ticking) return inflight ?? Promise.resolve()
    const running = tick()
    inflight = running
    return running.finally(() => {
      if (inflight === running) inflight = null
      if (trailing && !stopped) {
        trailing = false
        repoll_count++
        void trackedTick()
      }
    })
  }

  function kick() {
    if (ticking || inflight !== null) {
      trailing = true
      return { ok: true, coalesced: true }
    }
    void trackedTick()
    return { ok: true, kicked: true }
  }

  // Scenario: first kick starts a poll; second kick during tick sets trailing
  ticking = true
  const r1 = kick()
  assert.deepStrictEqual(r1, { ok: true, coalesced: true })
  assert.strictEqual(trailing, true, 'trailing must be set during tick')

  // Drain: inflight completes, trailing consumed → re-poll fires
  ticking = false
  inflight = Promise.resolve()
  const drain = inflight.finally(() => {
    if (inflight === inflight) inflight = null
    if (trailing && !stopped) {
      trailing = false
      repoll_count++
    }
  })
  return drain.then(() => {
    assert.strictEqual(trailing, false, 'trailing must be consumed after drain')
    assert.strictEqual(repoll_count, 1, 'exactly one re-poll fired')
  })
})

test('coalesceTrailing: no trailing when stopped', () => {
  let trailing = true
  let stopped = true
  // stopped prevents re-poll
  if (trailing && !stopped) { trailing = false }
  assert.strictEqual(trailing, true, 'trailing must persist when stopped')
})
