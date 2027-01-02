import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { createObservedSchedulerInvoker } from '../../production-runtime/src/scheduler-invoker.js'
import { createParentRpcHandler, BROKER_RPC_METHOD } from '../../agent-router/src/parent-rpc-relay.js'
import { scheduledCommands, scheduledCommandBinder } from '../../agent-router/src/process/scheduler-receipt.js'
import { eventCorrelationMethods } from '../../agent-router/src/process/event-correlation.js'
import { buildRunRecord } from '../../scheduler/src/history/history-model.js'
import { registerCommandResult } from '../../broker/src/registry.js'

const domainId = randomUUID(), version = randomUUID()
const header = 'workflow-create/v1 ' + domainId + ' ' + version + '\n'
const create = (id = '@scheduled') => ({ capabilityId: 'workflow_execute', operation: 'create_instance',
  args: { domainId, definitionVersionId: id, contextPayload: { text: 'private original' }, metadata: null } })
const report = status => '\n```scheduler-result\n' + JSON.stringify({ final_status: status, counters: {} }) + '\n```'
function makeRequest(message) {
  return { jobId: randomUUID(), sessionId: randomUUID(), agentId: randomUUID(), occurrenceId: randomUUID(),
    requestId: randomUUID(), runId: randomUUID(), payloadHash: 'sha256:' + 'a'.repeat(64), message }
}
const created = { workflowInstanceId: randomUUID(), currentNodeVisitId: randomUUID(),
  currentContextRevisionId: randomUUID(), workflowStateVersion: 1, eventSequence: 1 }
const ok = { ok: true, result: created }
const refusal = { ok: false, error: { code: 'definition_version_not_found', status: 404 } }
async function run({ message = header + 'do work', reply = '', answer = () => ok, action = send => send(create()) } = {}) {
  const req = makeRequest(message), evidence = [], writes = []
  const router = { registrySnapshot: () => [], async runTurnWithRouteChain(agentId, args) {
    assert.equal(args.message, message.replace('\r\n','\n').startsWith(header) ? 'do work' : message)
    args.opts.onDispatch()
    const execution = { settled: false }, id = randomUUID()
    const proc = { agentId, state: 'READY', executions: new Map([[id, execution]]) }
    scheduledCommandBinder(proc, args.sessionId, args.opts)(execution)
    const relay = createParentRpcHandler({ agentId, log: { log() {} }, getProc: () => proc,
      getBrokerGateway: () => ({ execute(input, context) {
        assert.equal(context.agentId, agentId)
        writes.push(input)
        return answer(input)
      } }) })
    await action(input => relay(BROKER_RPC_METHOD, input, { turnExecutionId: id }), execution)
    execution.settled = true
    return { reply }
  } }
  const invoke = createObservedSchedulerInvoker({ router, writeEvidence: value => evidence.push(value) })
  const outcome = await invoke(req)
  const record = buildRunRecord({ occurrence: req, classification: {
    state: outcome.status === 'ok' ? 'succeeded' : 'failed' }, outcome })
  return { outcome, writes, evidence, record }
}

test('a completed turn cannot conceal the rejected create, with or without a PASS block', async () => {
  for (const reply of ['completed without errors', report('PASS'), report('PARTIAL'), report('FAIL')]) {
    const { outcome, evidence, record, writes } = await run({ message: 'legacy', reply, answer: () => refusal,
      action: send => send(create(randomUUID())) })
    assert.equal(writes.length, 1)
    assert.equal(outcome.status, 'ok')
    assert.equal(record.status_view, 'success')
    assert.equal(record.result_status, 'FAIL')
    if (!reply.includes('scheduler-result')) assert.equal(record.result.counters.rejected, 1)
    assert.equal(evidence[0].scheduledWorkflow.rejected, 1)
    assert.doesNotMatch(JSON.stringify(record), /private original/)
  }
})

test('one canonical id, no change of caller, payload or success, no implicit business PASS', async () => {
  for (const id of [undefined, version]) {
    const command = create(id)
    const { writes, record } = await run({ action: async send => assert.deepEqual(await send(command), ok) })
    assert.deepEqual(writes, [create(version)])
    assert.equal(command.args.definitionVersionId, id ?? '@scheduled')
    assert.equal(record.result_status, null)
  }
  const { record, outcome } = await run({ reply: report('PASS') })
  assert.equal(outcome.scheduledWorkflow.succeeded, 1)
  assert.equal(outcome.scheduledWorkflow.unknown, 0)
  assert.equal(record.result_status, 'PARTIAL')
  assert.equal(outcome.summary, report('PASS'))
  const noCall = await run({ reply: report('PASS'), action: () => {} })
  assert.equal(noCall.record.result_status, 'PARTIAL')
  const legacy = await run({ message: 'legacy', reply: report('PASS'), action: () => {} })
  assert.equal(legacy.record.result_status, 'PASS')
})

test('reject changed domain/version before any write, refuse concurrent and late repeats', async () => {
  for (const value of [create(randomUUID()), { ...create(), args: { ...create().args, domainId: randomUUID() } }]) {
    const { writes, record } = await run({ action: send => send(value) })
    assert.deepEqual(writes, [])
    assert.equal(record.result_status, 'FAIL')
  }
  const { writes, record } = await run({ action: send => Promise.all([send(create()), send(create())]), reply: report('PASS') })
  assert.equal(writes.length, 1)
  assert.equal(record.result_status, 'PARTIAL')
})

test('unknown effects are not definite rejections and never force a retry', async () => {
  for (const status of [409, 500, undefined]) {
    const { writes, record, outcome } = await run({ reply: report('PASS'), answer: () => ({ ok: false, error: { status } }) })
    assert.equal(writes.length, 1)
    assert.equal(outcome.scheduledWorkflow.unknown, 1)
    assert.equal(record.result_status, 'PARTIAL')
  }
  const { record } = await run({ action: send => {
    void send(create())
  }, answer: () => new Promise(() => {}) })
  assert.equal(record.result.counters.unresolved, 1)
})

test('ignore text errors and read failures, preserve invalid report diagnostics', async () => {
  const { record } = await run({ message: 'legacy', reply: 'FAIL isError:true 404 ' + report('PASS'), answer: () => refusal,
    action: send => send({ capabilityId: 'workflow_instance_detail', operation: 'read', args: {} }) })
  assert.equal(record.result_status, 'PASS')
  const bad = await run({ reply: '```scheduler-result\n{\n```', answer: () => refusal })
  assert.equal(bad.record.result_recorded, false)
  assert.equal(bad.record.result_error_code, 'UNPARSEABLE')
  assert.equal(bad.evidence[0].scheduledWorkflow.rejected, 1)
})

test('malformed header, mismatched coordinates and a substituted object cannot bind', () => {
  assert.throws(() => scheduledCommands(makeRequest(header.replace(version, 'latest') + 'do work')))
  assert.throws(() => scheduledCommands(makeRequest('workflow-create/v1\nwork')))
  const req = makeRequest(header + 'do work')
  const commands = scheduledCommands(req)
  const opts = { scheduledCommands: commands.token, callerCorrelation: req }
  assert.throws(() => scheduledCommandBinder(req, req.sessionId, { ...opts, scheduledCommands: {} }))
  assert.throws(() => scheduledCommandBinder(req, req.sessionId, { ...opts, callerCorrelation: { ...req, runId: 'other' } }))
  commands.finish()
  assert.throws(() => scheduledCommandBinder(req, req.sessionId, opts))
})

test('native errors are surfaced only for the registered command, without replacing policy blocks', async () => {
  let hook
  const tool = { name: 'workflow_execute' }
  registerCommandResult({ tools: { get: () => tool }, on(name, fn) {
    assert.equal(name, 'tools/post-execute')
    hook = fn
  } }, [tool])
  const accept = { kind: 'accept' }, result = { value: refusal, content: [{ type: 'text', text: 'safe' }] }
  const dispatch = (exec, response, next = accept) => hook(exec, response, async () => next)
  assert.equal((await dispatch(tool, result)).kind, 'block')
  assert.equal(await dispatch(tool, { value: ok }), accept)
  assert.equal(await dispatch({ ...tool, parent: {} }, result), accept)
  const prior = { kind: 'block', feedback: ['denied'] }
  assert.equal(await dispatch(tool, result, prior), prior)
})

test('a matched native error vetoes a false PASS, excluding other turns, replay and undispatched calls', async () => {
  const { record, evidence } = await run({ reply: report('PASS'), action: (_send, e) => {
    Object.assign(e, { currentTurnNumber: 1, terminalEvent: null, lastFedSeq: 0 })
    const feed = (seq, turn = 1, isError = true) => eventCorrelationMethods.feedExecution.call({}, e,
      { type: 'tool/result', data: { turn, message: { content: [{ type: 'tool-result', isError }] } } }, seq)
    feed(1)
    e.receiptMessageSeen = true
    feed(2, 2)
    feed(3, 1, false)
    feed(4)
    feed(4)
    e.laterTurnStartSeen = true
    feed(5)
  } })
  assert.equal(record.result_status, 'PARTIAL')
  assert.equal(evidence[0].scheduledWorkflow.toolErrors, 1)
  assert.equal(evidence[0].scheduledWorkflow.attempted, 0)
})

test('a reported wake remains joinable after a negative observation', async () => {
  const sent = [{ target_agent_id: randomUUID(), workflow_instance_id: randomUUID(),
    request_id: randomUUID(), session_id: randomUUID() }]
  const reply = '```scheduler-result\n' + JSON.stringify({ final_status: 'PASS', counters: { scanned: 3 }, wake_sent: sent }) + '\n```'
  const { record } = await run({ answer: () => refusal, reply })
  assert.equal(record.result_status, 'FAIL')
  assert.deepEqual(record.result.wake_sent, sent)
  assert.equal(record.result.counters.scanned, 3)
})

test('processing, duplicate and unknown conflicts require reconciliation while a version refusal is final', async () => {
  for (const [status, code, refused] of [[425, 'command_still_processing', false],
    [409, 'idempotency_conflict', false], [409, 'unrecognized', false],
    [409, 'version_not_published', true], [409, 'workflow_state_version_conflict', true]]) {
    for (const reply of ['', report('PASS'), report('FAIL')]) {
      const { outcome, record, writes } = await run({ reply, answer: () => ({ ok: false, error: { code, status } }) })
      assert.equal(record.result_status, refused || reply === report('FAIL') ? 'FAIL' : 'PARTIAL')
      assert.equal(outcome.scheduledWorkflow.rejected, Number(refused))
      assert.equal(outcome.scheduledWorkflow.unknown, Number(!refused))
      if (!refused && !reply) assert.match(record.result.notes, /Reconcile/)
      assert.equal(writes.length, 1)
    }
  }
})

test('a CRLF header is canonicalized only at the first boundary, ordinary job text is untouched', async () => {
  const crlf = await run({ message: header.replace('\n', '\r\n') + 'do work' })
  assert.deepEqual(crlf.writes, [create(version)])
  const plain = await run({ message: 'workflow-create/v1.md changelog', action: send => send(create(version)) })
  assert.equal(plain.outcome.status, 'ok')
  assert.deepEqual(plain.writes, [create(version)])
})

test('revalidate the serialized report after a PASS veto, retaining evidence on overflow', async () => {
  const empty = JSON.stringify({ final_status: 'PASS', counters: { '': 1 } })
  for (const [bytes, overflow] of [[16381, false], [16383, true]]) {
    const padding = 'x'.repeat(bytes - Buffer.byteLength(empty))
    const body = JSON.stringify({ final_status: 'PASS', counters: { [padding]: 1 } })
    assert.equal(Buffer.byteLength(body), bytes)
    const reply = '```scheduler-result\n' + body + '\n```'
    const { outcome, evidence, record, writes } = await run({ reply,
      answer: () => ({ ok: false, error: { code: 'command_still_processing', status: 425 } }) })
    assert.equal(writes.length, 1)
    assert.equal(outcome.status, 'ok')
    assert.equal(evidence[0].summary, reply)
    assert.equal(evidence[0].scheduledWorkflow.unknown, 1)
    assert.equal(record.result_recorded, !overflow)
    assert.equal(record.result_error_code, overflow ? 'OVERSIZE' : null)
    assert.equal(record.result_status, overflow ? null : 'PARTIAL')
    assert.equal(overflow ? record.result : Buffer.byteLength(JSON.stringify(record.result)), overflow ? null : 16384)
  }
})

test('malformed or contradictory create acknowledgements cannot seal the command', async () => {
  for (const ack of [null, [], {}, { workflowInstanceId: randomUUID() },
    ...Object.keys(created).map(k => ({ ...created, [k]: undefined })),
    { ...created, currentNodeVisitId: 1 }, { ...created, workflowStateVersion: '1' },
    { ...created, workflowStateVersion: 2 }, { ...created, eventSequence: 2 }]) {
    const { outcome, record } = await run({ reply: report('PASS'), answer: () => ({ ok: true, result: ack }) })
    assert.equal(outcome.scheduledWorkflow.unknown, 1)
    assert.equal(outcome.scheduledWorkflow.succeeded, 0)
    assert.equal(record.result_status, 'PARTIAL')
  }
  const mixed = await run({ answer: () => ({ ...ok, error: refusal.error }) })
  assert.equal(mixed.outcome.scheduledWorkflow.unknown, 1)
})

test('a valid command receipt must match the operation, the instance and its version', async () => {
  const iid = created.workflowInstanceId
  const change = { ...created, workflowStateVersion: 2, eventSequence: 2,
    submissionId: randomUUID(), sourceNodeVisitId: randomUUID() }
  const governance = { workflowInstanceId: iid, workflowStateVersion: 2, eventSequence: 2, replayed: false }
  const escalation = { assistanceCaseId: randomUUID(), reason: 'RETURN_POLICY_EXHAUSTED' }
  for (const [operation, result, valid] of [
    ['transition', change, true], ['transition', { ...change, submissionId: null }, true],
    ['transition', { ...change, returnPolicyEscalation: escalation, workflowStateVersion: 3, eventSequence: 3 }, true],
    ['transition', { ...change, workflowInstanceId: randomUUID() }, false],
    ['transition', { ...change, sourceNodeVisitId: change.currentNodeVisitId }, false],
    ['transition', { ...change, workflowStateVersion: 3 }, false],
    ['transition', { ...change, returnPolicyEscalation: escalation }, false],
    ['cancel_instance', governance, true], ['archive_instance', governance, true],
    ['cancel_instance', { ...governance, replayed: 'true' }, false],
    ['archive_instance', { ...governance, workflowInstanceId: randomUUID() }, false],
  ]) {
    const { outcome } = await run({ message: 'legacy', answer: () => ({ ok: true, result }),
      action: send => send({ capabilityId: 'workflow_execute', operation,
        args: { workflowInstanceId: iid, expectedWorkflowStateVersion: 1 } }) })
    assert.equal(outcome.scheduledWorkflow.succeeded, Number(valid))
    assert.equal(outcome.scheduledWorkflow.unknown, Number(!valid))
  }
})

test('a lost response after commit cannot send a second create or change a frozen result', async () => {
  for (const late of [false, true]) {
    const reply = Promise.withResolvers()
    let accepted = 0, pending
    const { record, writes, outcome } = await run({ reply: report('PASS'),
      answer: () => { accepted++; return reply.promise },
      action: async send => {
        pending = send(create())
        assert.equal(accepted, 1)
        if (!late) {
          reply.reject(new Error('response lost'))
          await assert.rejects(pending, /response lost/)
        }
        assert.equal((await send(create())).ok, false)
      } })
    assert.equal(writes.length, 1)
    assert.equal(accepted, 1)
    assert.equal(record.result_status, 'PARTIAL')
    assert.equal(outcome.scheduledWorkflow.unknown, 1)
    assert.equal(outcome.scheduledWorkflow.rejected, 1)
    if (late) {
      reply.resolve(ok)
      await pending
      assert.equal(outcome.scheduledWorkflow.succeeded, 0)
      assert.equal(outcome.scheduledWorkflow.unknown, 1)
      assert.equal(record.result_status, 'PARTIAL')
    }
  }
})
