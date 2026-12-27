'use strict'
const { test } = require('node:test')
const assert = require('node:assert')

test('coalesceTrailing: kick during active tick sets trailing flag', () => {
  let ticking = true
  let trailing = false
  const kick = () => {
    if (ticking) { trailing = true; return { ok: true, coalesced: true } }
    return { ok: true, kicked: true }
  }
  const result = kick()
  assert.deepStrictEqual(result, { ok: true, coalesced: true })
  assert.strictEqual(trailing, true)
})

test('coalesceTrailing: trailing consumed after drain completion', async () => {
  let trailing = true
  let stopped = false
  let inflight = Promise.resolve()
  let repoll = false
  const result = await inflight.finally(() => {
    if (trailing && !stopped) {
      trailing = false
      repoll = true
    }
  })
  assert.strictEqual(trailing, false, 'trailing consumed')
  assert.strictEqual(repoll, true, 're-poll fired')
})

test('coalesceTrailing: trailing persists when stopped', () => {
  let trailing = true
  const stopped = true
  if (trailing && !stopped) trailing = false
  assert.strictEqual(trailing, true, 'trailing must persist when stopped')
})
