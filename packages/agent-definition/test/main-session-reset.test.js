import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeAgentEntry, normalizeMainSessionReset } from '../src/definition.js'

test('AC1: absent mainSessionReset preserves legacy behavior (omitted)', () => {
  const rec = normalizeAgentEntry({ id: 'agt_hr-agent', name: 'HR' })
  assert.equal('mainSessionReset' in rec, false)
})

test('AC2: valid daily & never policies pass', () => {
  const daily = normalizeMainSessionReset({ mode: 'daily', at: '04:00', timezone: 'Asia/Shanghai' })
  assert.deepEqual(daily, { mode: 'daily', at: '04:00', timezone: 'Asia/Shanghai' })
  const sized = { ...daily, maxBytes: 3145728 }
  assert.deepEqual(normalizeMainSessionReset(sized), sized)
  for (const maxBytes of [0, -1, 1.25, null, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => normalizeMainSessionReset({ ...daily, maxBytes }), /maxBytes/)
  }
  const never = normalizeMainSessionReset({ mode: 'never' })
  assert.deepEqual(never, { mode: 'never' })
})

test('AC2: fail-loud on missing/invalid fields or unknown keys', () => {
  assert.throws(() => normalizeMainSessionReset({ mode: 'weekly' }), /mode must be/)
  assert.throws(() => normalizeMainSessionReset({ mode: 'daily', timezone: 'Asia/Shanghai' }), /explicit 'HH:MM'/)
  assert.throws(() => normalizeMainSessionReset({ mode: 'daily', at: '25:00', timezone: 'Asia/Shanghai' }), /explicit 'HH:MM'/)
  assert.throws(() => normalizeMainSessionReset({ mode: 'daily', at: '04:00' }), /valid IANA timezone/)
  assert.throws(() => normalizeMainSessionReset({ mode: 'daily', at: '04:00', timezone: 'Mars/Olympus' }), /valid IANA timezone/)
  assert.throws(() => normalizeMainSessionReset({ mode: 'never', at: '04:00' }), /must not carry/)
  assert.throws(() => normalizeMainSessionReset({ mode: 'never', maxBytes: 1 }), /must not carry/)
  assert.throws(() => normalizeMainSessionReset({ mode: 'daily', at: '04:00', timezone: 'Asia/Shanghai', extra: 1 }), /unsupported field/)
})
