import { array, check, hashBytes, string, unique, uuid } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { identical, one } from './facts.js'
import { verifyNativeSequence } from './verify-sequence.js'

function usageOf(u) {
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens
  check([u.prompt_tokens,u.completion_tokens,cached].every(i => Number.isSafeInteger(i) && i >= 0))
  check(u.prompt_tokens >= cached && u.total_tokens === u.prompt_tokens + u.completion_tokens)
  return { inputTokens:u.prompt_tokens-cached, outputTokens:u.completion_tokens, cacheReadTokens:cached }
}

/** Parse the actual provider bytes separately from the adapter and the
 * conversation. No inferred request or reconstructed tool arguments. */
export function providerReply(raw) {
  const text = new TextDecoder('utf-8',{fatal:true}).decode(raw)
  let done = false
  let finish = null
  let content = ''
  let id = null
  let name = null
  let args = ''
  let usage
  const fragments = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    check(!done && line.startsWith('data:'), 'INTERRUPTED')
    const value = line.slice(5).trim()
    if (value === '[DONE]') {
      done = true
      continue
    }
    const { choices,usage:totals } = JSON.parse(value)
    if (totals) {
      check(!usage)
      usage = usageOf(totals)
    }
    if (array(choices).length === 0) continue
    const [choice] = array(choices,1)
    check(!finish && !choice.delta?.reasoning_content && choice.index === 0)
    if (choice.delta?.content != null) {
      check(typeof choice.delta.content === 'string')
      content += choice.delta.content
      if (choice.delta.content.length) fragments.push({type:'text-delta',index:0,text:choice.delta.content})
    }
    for (const item of array(choice.delta?.tool_calls ?? [])) {
      check(item.index === 0)
      if (item.id) {
        check(!id || id === item.id)
        id = string(item.id)
      }
      if (item.function?.name) {
        check(!name || name === item.function.name)
        name = string(item.function.name)
      }
      const part = item.function?.arguments ?? ''
      check(typeof part === 'string')
      check(id && name)
      fragments.push({type:'tool-call-delta',index:0,id,name,argumentsDelta:part})
      args += part
    }
    if (choice.finish_reason) finish = choice.finish_reason
  }
  check(done && ['tool_calls','stop'].includes(finish), 'INTERRUPTED')
  if (finish === 'stop') check(!id && !name && !args && content)
  else check(id && name === 'workflow_execute' && args && !content)
  return { id, name, args, content, finish, fragments, usage }
}

function dispatch(h, group, observed, build, prompt, {prior,defer}) {
  check(group.length > 4)
  const [prepare, send, receive] = group
  const settlement = group.at(-1)
  const chunks = group.slice(3,-1)
  check(prepare.stage === 'PREPARE' && send.stage === 'SEND' && receive.stage === 'RECEIVE' &&
    settlement.stage === 'SETTLE' && chunks.every(e => e.stage === 'CHUNK'))
  const { status, request, response, inputLength, outputLength } = observed
  check(['200','503'].includes(status))
  const n = send.native
  for (const [i,e] of group.entries()) {
    const m = e.native
    check(m.invocationId === n.invocationId && m.attemptOrdinal === n.attemptOrdinal && m.retryOf === n.retryOf &&
      m.turn === (prior ? '2' : '1') && m.step === n.step && m.seq === n.seq && m.model === build.model && m.provider === 'deepseek-official' &&
      m.statusCode === (i > 1 ? status : null) && (e.stage === 'CHUNK' || m.offset === null) &&
      m.outcome === (e !== settlement ? 'OPEN' : status === '200' ? 'OK' : 'ERROR'))
  }
  identical(h.json(prepare,'PREPARE'),{ step:n.step, model:build.model, route:build.route })
  const payload = h.bytes(send,'SEND')
  check(hashBytes(payload) === request && String(payload.length) === inputLength, 'DIGEST_MISMATCH')
  const input = h.json(send,'SEND')
  check(input.model === build.model && input.stream === true && input.thinking.type === 'disabled' &&
    array(input.tools,1)[0].function.name === 'workflow_execute' &&
    input.messages.findLast(m => m.role === 'user')?.content === prompt.message)
  const headers = h.json(receive,'RECEIVE')
  check(headers.status === Number(status) && headers.headers['content-type'].startsWith(
    status === '200' ? 'text/event-stream' : 'application/json'))
  let size = 0
  const raw = Buffer.concat(chunks.map(row => {
    check(row.native.offset === String(size), 'INTERRUPTED')
    const bytes = h.bytes(row,'CHUNK')
    size += bytes.length
    check(bytes.length && size <= 2 * 1024 * 1024,'RESOURCE_LIMIT')
    return bytes
  }))
  check(String(size) === outputLength && hashBytes(raw) === response, 'DIGEST_MISMATCH')
  const value = status === '200' ? providerReply(raw) : null
  if (value) check(value.finish === (n.step === '1' && !defer ? 'tool_calls' : 'stop'))
  else check(JSON.parse(raw).error.message === 'retry once')
  identical(h.json(settlement,'SETTLE'),{eof:true, byteLength:outputLength, done:!!value, finish:value?.finish ?? null})
  return { input, request, value, native:n, status, rows:group }
}

export function verifyModels(h, stream, events, job, build, observations, context) {
  const {offset,defer} = context
  const models = stream.filter(e => e.kind === 'MODEL')
  const starts = models.filter(e => e.stage === 'PREPARE')
  const ids = unique(starts,e => uuid(e.native.invocationId))
  check(models.every(e => ids.has(e.native.invocationId)))
  unique(array(build.failures))
  check(build.failures.every(k => Number.isInteger(k) && k >= 1 && k <= (build.retryDelayMs ? 5 : 4)))
  const planOfSteps = (defer ? [1] : [1,2]).flatMap(step =>
    build.failures.includes(offset+step) ? [[step,1,'503'],[step,2,'200']] : [[step,1,'200']])
  array(starts,planOfSteps.length)
  const calls = starts.map((start,i) => {
    const id = start.native.invocationId
    const group = models.filter(e => e.native.invocationId === id)
    const from = stream.indexOf(start)
    check(group.every((e,j) => stream[from+j] === e))
    const expected = observations.shift()
    check(expected,'INDEX_LAG')
    const attempt = dispatch(h,group,expected,build,job.prompt,context)
    const { native:n, status } = attempt
    const [step,ordinal,expectedStatus] = planOfSteps[i]
    check(n.step === String(step) && n.attemptOrdinal === String(ordinal) &&
      n.retryOf === (ordinal > 1 ? starts[i-1].native.invocationId : null) && status === expectedStatus)
    check(step === 2 || !attempt.input.messages.some(m => m.role === 'tool'))
    return attempt
  })
  for (const [i,c] of calls.entries()) {
    if (c.status === '503') check(calls[i+1].request === c.request)
  }
  verifyNativeSequence(stream,events,calls,build,context)
  if (defer) {
    const [reply] = array(calls.filter(c => c.status === '200'),1)
    check(reply.value.content === job.prompt.reply && !job.tool)
    return {attempts:calls.map(c => c.native.invocationId)}
  }
  const [planner,final] = array(calls.filter(c => c.status === '200'),2)
  const plan = planner.value
  check(plan.id === job.tool.callId && final.value.content === job.prompt.reply)
  const result = one(final.input.messages,m => m.role === 'tool')
  check(result.tool_call_id === plan.id)
  const [mention] = array(final.input.messages.findLast(m => m.role === 'assistant').tool_calls,1)
  check(mention.id === plan.id && mention.function.name === plan.name && mention.function.arguments === plan.args)
  return { plan, shown:result.content, attempts:calls.map(c => c.native.invocationId) }
}
