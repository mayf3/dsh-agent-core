import { array, check, string, uuid } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { identical } from './facts.js'

function requireInput(header, request, build, step, {prior,transcript}) {
  const { config, system, tools } = header
  check(config.model === build.model && config.provider === 'deepseek-official' && config.maxTokens === 2048)
  check(request.model === config.model && request.max_tokens === config.maxTokens && request.stream_options.include_usage)
  if (transcript) {
    // First send excludes the current tool exchange. Second send includes it
    // but never the final answer. Retries must carry this same full prefix.
    identical(request.messages,[{role:'system',content:system},...transcript.slice(0,step === 1 ? -3 : -1)])
  } else {
    const roles = ['system',...(prior ? ['user','assistant'] : []),'user']
    if (step === 2) roles.push('assistant','tool')
    identical(request.messages.map(m => m.role),roles)
    if (prior) {
      identical(request.messages.slice(1,3),[
        {role:'user',content:prior.message},{role:'assistant',content:prior.reply},
      ])
    }
  }
  check(request.messages[0].content === string(system))
  const [{ name,description,parameters }] = array(tools,1)
  identical(request.tools,[{ type:'function',function:{ name,description,parameters } }])
}

function verifyRetry(take,step,retries,turn) {
  const failure = take('assistant/chunk').chunk
  check(failure.type === 'finish' && failure.reason.kind === 'error' &&
    failure.reason.failure.code === 'SERVER' && failure.reason.failure.status === 503)
  const schedule = take('llm/retry')
  const resume = take('llm/retry-started')
  const retryId = uuid(schedule.retryId)
  check(!retries.has(retryId) && schedule.mode === 'normal' && schedule.provider === 'deepseek-official' &&
    schedule.maxRetries === 1 && schedule.retry === 1 && Number.isFinite(schedule.delayMs) && schedule.delayMs >= 0)
  retries.add(retryId)
  identical(schedule.failure,failure.reason.failure)
  identical(resume,{ retryId,turn,step,retry:1 })
}

function verifySuccess(take,value,build,step,defer) {
  const chunk = () => take('assistant/chunk').chunk
  const first = step === 1 && !defer
  const block = first
    ? { type:'tool-call',id:value.id,name:value.name,arguments:value.args }
    : { type:'text',text:value.content }
  identical(chunk(),{ type:'block-start',index:0,blockType:block.type })
  for (const delta of value.fragments) identical(chunk(),delta)
  identical(chunk(),{ type:'block-end',index:0,block })
  check(value.usage)
  identical(chunk(),{ type:'usage',usage:value.usage })
  identical(chunk(),{ type:'finish',reason:{kind:first ? 'tool-calls' : 'stop'} })
  const { message,usage } = take('assistant/message')
  identical(usage,value.usage)
  identical(message.source,{kind:'model',provider:'deepseek-official',model:build.model})
  check(message.role === 'assistant' && string(message.id))
  identical(message.content,[block])
}

/** Compare the ordered native stream to the physical adapter boundaries.
 * A fresh JSONL digest alone would not detect a mutually consistent but
 * misattributed message, an early tool result, or one missing model delta.
 * One first turn without a tool may precede the installed two-step route. */
export function verifyNativeSequence(stream, events, calls, build, context = {}) {
  const { prior, defer } = context
  const {turn = prior ? 2 : 1,keep = defer} = context
  let offset = 0
  let position = 0
  let step = 1
  const retries = new Set()
  function expect(kind,stage) {
    const row = stream[offset++]
    check(row?.kind === kind && row.stage === stage,'INDEX_LAG')
    return row
  }
  function take(type) {
    const { native } = expect('SESSION','EVENT')
    const row = events[position++]
    check(row?.type === type && native.eventType === type && native.seq === String(row.seq))
    if (!['agent/inbox/spliced','request/header','request/context','user/message'].includes(type)) {
      check(row.data.turn === turn && (type.startsWith('turn/') || row.data.step === step))
    }
    return row.data
  }
  expect('TRANSFER','RECEIVE')
  if (turn === 1) expect('SESSION','OPEN')
  take('agent/inbox/spliced')
  take('turn/start')
  take('agent/inbox/spliced')
  take('step/start')
  take('user/message')
  let header = context.header
  if (turn === 1) {
    const first = take('request/header')
    const initial = take('request/context')
    check(first.reason === 'initial' && initial.model === build.model && initial.provider === 'deepseek-official')
    header = first.header
  }
  expect('SESSION','FLUSH')
  for (const attempt of calls) {
    check(attempt.native.step === String(step))
    requireInput(header,attempt.input,build,step,context)
    for (const row of attempt.rows) check(expect('MODEL',row.stage) === row)
    if (attempt.status === '503') {
      verifyRetry(take,step,retries,turn)
      expect('SESSION','FLUSH')
      continue
    }
    if (step === 1 && !defer) expect('TOOL','ARGUMENTS')
    verifySuccess(take,attempt.value,build,step,defer)
    if (step === 1 && !defer) {
      take('tool/call')
      expect('SESSION','FLUSH')
      for (const stage of ['POLICY','ENTER','INPUT']) expect('TOOL',stage)
      expect('TRANSFER','SEND')
      expect('TRANSFER','SETTLE')
      expect('TOOL','OUTPUT')
      expect('TOOL','RETURN')
      take('tool/result')
      take('step/end')
      step = 2
      take('step/start')
      expect('SESSION','FLUSH')
      expect('TOOL','PRESENT')
      expect('TOOL','SETTLE')
    } else {
      take('step/end')
      take('turn/end')
      expect('SESSION','FLUSH')
      step = 3
    }
  }
  if (!keep) expect('SESSION','CLOSE')
  expect('TRANSFER','SETTLE')
  check(step === 3 && offset === stream.length && position === events.length)
}
