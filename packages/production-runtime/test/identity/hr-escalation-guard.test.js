import assert from 'node:assert/strict'
import test from 'node:test'
import { createFeishuDeliver } from '../../../scheduler-router/src/index.js'
import {
  createHrEscalationProcessor,
  deliverHrEscalationNotification,
} from '../../src/workflow/hr-escalation-guard.js'

const workflowInstanceId = '12345678-1234-4567-8123-123456789012'
const nodeVisitId = '87654321-1234-4567-8123-123456789012'
const coordinates = {
  workflowInstanceId, nodeVisitId,
  reason: 'AGENT_DISABLED',
  generation: 3,
  requestId: `wfhr-${workflowInstanceId}-${nodeVisitId}-AGENT_DISABLED-3`,
}
const wake = {
  ...coordinates, phase: 'HR_ESCALATION', ownerPrincipalId: null,
  targetAgentId: 'agent-demo', deadlineAt: '2031-12-17T06:15:00Z',
}
const current = { workflowInstanceId, nodeVisitId, generation: 3, escalationActive: true }
const sensitive = 'Bearer fake-token secret=private-key private conversation'
const enabled = { workflowTimerEscalationEnabled: true }
const never = () => new Promise(() => {})

function setup(overrides = {}) {
  const logs = []
  const processor = createHrEscalationProcessor({
    ...enabled,
    readback: () => ({ ok: true, result: current }),
    log: (event, fields) => logs.push({ event, fields }),
    ...overrides,
  })
  return { processor, logs }
}

function checkAudit(logs, result) {
  const { event, fields } = logs.at(-1)
  assert.equal(event, 'hr_escalation_guard')
  assert.equal(fields.status, result.status)
  assert.equal(fields.businessStatus, result.businessStatus)
  assert.equal(fields.notificationStatus, result.notificationStatus)
  for (const entry of logs) {
    assert.equal(entry.fields.redacted, true)
    for (const [key, value] of Object.entries(coordinates)) assert.equal(entry.fields[key], value)
  }
  assert.doesNotMatch(JSON.stringify({ logs, result }), /bearer|fake-token|private-key|private conversation/i)
}

for (const [scenario, patch, category] of [
  ['stale generation', { generation: 4 }, 'stale_generation'],
  ['conflicting nested generation', { visit: { generation: 2 } }, 'stale_generation'],
  ['conflicting Visit aliases', { nodeVisit: { generation: 3 }, visit: { generation: 4 } }, 'stale_generation'],
  ['terminal secondary Visit', { nodeVisit: { generation: 3 }, visit: { generation: 4, status: 'COMPLETED' } }, 'terminal'],
  ['secondary Visit identity mismatch', { nodeVisit: { generation: 3 }, visit: { nodeVisitId: workflowInstanceId } }, 'invalid'],
  ['nested workflow Visit recovery', { workflow: { visit: { recovered: true } } }, 'recovered'],
  ['recovered exception', { recovered: true }, 'recovered'],
  ['recovered target', { targetAgent: { disabled: false } }, 'recovered'],
  ['enabled target', { targetAgent: { enabled: true } }, 'recovered'],
  ['runnable target', { targetAgent: { runnable: true } }, 'recovered'],
  ['nested runnable target', { instance: { nodeVisit: { targetAgent: { runnable: true } } } }, 'recovered'],
  ['conflicting target aliases', { targetAgent: { status: 'DISABLED', state: 'ENABLED' } }, 'recovered'],
  ['nested target recovery', { visit: { targetAgentEnabled: true } }, 'recovered'],
  ['terminal visit', { nodeVisit: { status: 'COMPLETED' } }, 'terminal'],
  ['terminal instance', { instance: { terminal: true } }, 'terminal'],
  ['wrong workflow', { workflowInstanceId: nodeVisitId }, 'invalid'],
  ['wrong target', { targetAgent: { agentId: 'other-agent', disabled: true } }, 'invalid'],
  ['wrong current visit', { currentNodeVisitId: workflowInstanceId }, 'recovered'],
  ['missing identity', { nodeVisitId: undefined }, 'invalid'],
  ['unreadable generation', { generation: sensitive }, 'invalid'],
  ['unproven exception', { escalationActive: undefined }, 'invalid'],
]) {
  test(`HR readback stops on ${scenario} before invoking execution or notification`, async () => {
    const calls = []
    const { processor, logs } = setup({
      readback: () => ({ ...current, ...patch, detail: sensitive }),
      execute: () => calls.push('execute'),
      notify: () => calls.push('notify'),
      deliver: () => calls.push('deliver'),
    })
    const result = await processor.process(wake)
    assert.equal(result.status, 'STOP_NOOP')
    assert.equal(result.category, category)
    assert.equal(logs.at(-1).fields.category, category)
    assert.equal(result.steps, 0)
    assert.equal(result.notification, null)
    assert.deepEqual(calls, [])
    checkAudit(logs, result)
  })
}

test('disabled processor and notification helper make no remote calls', async () => {
  const calls = []
  const off = {
    workflowTimerEscalationEnabled: false,
    readback: () => calls.push('readback'),
    deliver: () => calls.push('delivery'),
  }
  const result = await setup(off).processor.process(wake)
  assert.equal(result.code, 'disabled')
  assert.equal(result.ok, false)
  assert.equal((await deliverHrEscalationNotification({ ...off, payload: wake })).deliveryStatus, 'NOT_ATTEMPTED')
  assert.deepEqual(calls, [])
})

test('default-off, pilot, and rollback mounts use the same switch for gate and notification', async t => {
  const previous = process.env.WORKFLOW_TIMER_ESCALATION_ENABLED
  t.after(() => {
    if (previous === undefined) delete process.env.WORKFLOW_TIMER_ESCALATION_ENABLED
    else process.env.WORKFLOW_TIMER_ESCALATION_ENABLED = previous
  })
  const calls = []
  const mount = () => createHrEscalationProcessor({
    readback() { calls.push('readback'); return current },
    deliver() { calls.push('deliver'); return { code: 0 } },
  })
  delete process.env.WORKFLOW_TIMER_ESCALATION_ENABLED
  assert.equal((await mount().process(wake)).code, 'disabled')
  process.env.WORKFLOW_TIMER_ESCALATION_ENABLED = 'true'
  assert.equal((await mount().process(wake)).notificationStatus, 'DELIVERED')
  process.env.WORKFLOW_TIMER_ESCALATION_ENABLED = 'false'
  assert.equal((await mount().process(wake)).code, 'disabled')
  assert.deepEqual(calls, ['readback', 'deliver'])
})

test('bounded step count cannot be bypassed by catching the last rejection', async () => {
  let notifications = 0
  const { processor, logs } = setup({
    maxSteps: 100, turnTimeoutMs: 900_000,
    execute({ step, remainingSteps }) {
      for (let i = 0; i < 5; i++) assert.equal(step(), i + 1)
      assert.equal(remainingSteps(), 0)
      assert.throws(step, /step_budget_exceeded/)
    },
    notify: () => notifications++,
  })
  assert.equal(processor.maxSteps, 5)
  assert.equal(processor.turnTimeoutMs, 300_000)
  const result = await processor.process(wake)
  assert.equal(result.status, 'STOP_BOUNDED')
  assert.equal(result.code, 'step_budget_exceeded')
  assert.equal(result.steps, 5)
  assert.equal(notifications, 0)
  checkAudit(logs, result)
})

test('a blocked Svc read aborts without an action and is eligible for recovery', async () => {
  let signal
  const { processor, logs } = setup({
    readbackTimeoutMs: 10,
    readback: (_, context) => { signal = context.signal; return never() },
    execute: () => assert.fail('unexpected action'),
  })
  const result = await processor.process(wake)
  assert.equal(result.code, 'readback_timeout')
  assert.equal(result.ok, false)
  assert.equal(signal.aborted, true)
  checkAudit(logs, result)
})

test('the turn includes readback time and refuses actions after the deadline', async () => {
  const calls = []
  let now = 100
  const { processor } = setup({
    clock: () => now,
    turnTimeoutMs: 100,
    readback() { now += 100; return current },
    execute: () => calls.push('execute'),
    deliver: () => calls.push('deliver'),
  })
  const result = await processor.process(wake)
  assert.equal(result.code, 'turn_timeout')
  assert.deepEqual(calls, [])
})

test('timeout aborts the executor, fences late steps and skips notification', async () => {
  let task
  let sent = false
  const { processor, logs } = setup({
    turnTimeoutMs: 150,
    execute(context) { task = context; return never() },
    deliver: () => { sent = true },
  })
  const result = await processor.process(wake)
  assert.equal(result.code, 'turn_timeout')
  assert.equal(task.signal.aborted, true)
  assert.throws(task.step, /turn_timeout/)
  assert.equal(sent, false)
  checkAudit(logs, result)
})

test('notify timeout records unknown delivery and fences late sends without replay', async () => {
  let callback
  let sent = 0
  const { processor, logs } = setup({
    turnTimeoutMs: 150,
    notify(context) { callback = context; return never() },
    deliver: () => sent++,
  })
  const result = await processor.process(wake)
  assert.equal(result.code, 'turn_timeout')
  assert.equal(result.notificationStatus, 'UNKNOWN')
  assert.equal(result.ok, true)
  assert.equal(callback.signal.aborted, true)
  assert.throws(() => callback.deliver({}), /delivery_fenced/)
  assert.equal(sent, 0)
  checkAudit(logs, result)
})

test('real Feishu adapter delivery records a separate fact from Svc business state', async () => {
  const calls = []
  const deliver = createFeishuDeliver({
    async reply(target, text) {
      calls.push('feishu.reply')
      assert.equal(target.chatId, 'oc_demo')
      assert.equal(text, 'private conversation')
      return { code: 0, messageId: sensitive, body: sensitive, resolved: true }
    },
  })
  const { processor, logs } = setup({
    readback: () => {
      calls.push('readback')
      return { ok: true, result: { ...current, targetAgentExists: true, targetAgent: { disabled: true }, body: sensitive } }
    },
    execute({ step }) {
      calls.push('execute')
      step()
      return { conversation: sensitive, resolved: true }
    },
    deliver,
    notificationText: 'private conversation',
    notificationDelivery: { mode: 'announce', channel: 'feishu', to: 'chat:oc_demo' },
  })
  const result = await processor.process(wake)
  assert.deepEqual(calls, ['readback', 'execute', 'feishu.reply'])
  assert.equal(result.notificationStatus, 'DELIVERED')
  assert.equal(result.notification.resolvesEscalation, false)
  assert.equal(result.notification.businessStateChanged, false)
  assert.equal(result.businessResolvedByNotification, false)
  assert.equal(result.businessAuthority, 'SVC_READBACK')
  assert.equal(result.businessStatus, 'ACTIVE')
  assert.equal(logs[0].event, 'hr_escalation_notification')
  assert.equal(logs[0].fields.notificationStatus, 'DELIVERED')
  assert.doesNotMatch(JSON.stringify(deliver.deliveries), /bearer|fake-token|private-key|private conversation/i)
  checkAudit(logs, result)
})

test('a notifier cannot forge business resolution or leak its untrusted fields', async () => {
  const { processor, logs } = setup({
    notify: () => ({ delivered: true, resolvesEscalation: true, businessStatus: 'RECOVERED', raw: sensitive }),
  })
  const result = await processor.process(wake)
  assert.equal(result.notificationStatus, 'DELIVERED')
  assert.equal(result.notification.resolvesEscalation, false)
  assert.equal(result.businessStatus, 'ACTIVE')
  checkAudit(logs, result)
})

test('delivery exceptions and rejected sends are separately recorded and redacted', async () => {
  for (const deliver of [
    () => { throw Object.assign(new Error(sensitive), { code: sensitive }) },
    () => ({ ok: false, code: sensitive, raw: sensitive }),
  ]) {
    const { processor, logs } = setup({ deliver })
    const result = await processor.process(wake)
    assert.equal(result.notificationStatus, 'NOT_DELIVERED')
    assert.equal(result.businessStatus, 'ACTIVE')
    assert.equal(result.notification.code, 'delivery_failed')
    checkAudit(logs, result)
  }
})

test('no readback or execution error payload reaches the guard result or audit', async () => {
  for (const override of [
    { readback: () => ({ ok: false, error: { code: sensitive, detail: sensitive } }) },
    { readback: () => { throw Object.assign(new Error(sensitive), { code: sensitive }) } },
    { execute: () => { throw Object.assign(new Error(sensitive), { code: sensitive }) } },
  ]) {
    const { processor, logs } = setup(override)
    const result = await processor.process(wake)
    assert.notEqual(result.status, 'PROCEEDED')
    checkAudit(logs, result)
  }
})

test('an inconclusive receipt never upgrades to positive Feishu delivery', async () => {
  for (const [receipt, status] of [
    [{}, 'UNKNOWN'], [{ deliveryStatus: 'UNKNOWN', ok: true }, 'UNKNOWN'],
    [{ deliveryStatus: 'NOT_ATTEMPTED', delivered: false }, 'NOT_ATTEMPTED'],
  ]) {
    const { processor, logs } = setup({ deliver: () => receipt })
    const result = await processor.process(wake)
    assert.equal(result.notificationStatus, status)
    assert.equal(result.notification.delivered, false)
    assert.equal(result.businessStatus, 'ACTIVE')
    checkAudit(logs, result)
  }
})
