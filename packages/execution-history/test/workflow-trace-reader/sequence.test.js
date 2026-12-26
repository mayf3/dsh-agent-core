import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { providerReply } from '../../src/workflow-trace-reader/verify-model.js'
import { verifyNativeSequence } from '../../src/workflow-trace-reader/verify-sequence.js'

function sample() {
  const stream = []
  const events = []
  const calls = []
  const model = 'synthetic'
  const provider = 'deepseek-official'
  const config = {model,provider,maxTokens:2048}
  const tool = {name:'workflow_execute',description:'move',parameters:{type:'object'}}
  const header = { config,system:'test',tools:[tool] }
  const row = (kind,stage,native = {}) => {
    const item = {kind,stage,native}
    stream.push(item)
    return item
  }
  let step = 1
  function event(type,data = {}) {
    const seq = events.length
    events.push({type,seq,data:{turn:1,step,...data}})
    row('SESSION','EVENT',{eventType:type,seq:String(seq)})
  }
  const chunk = chunk => event('assistant/chunk',{chunk})
  const flush = () => row('SESSION','FLUSH')
  const sse = (delta,finish_reason=null) => 'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\n'
  const end = 'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":3,"total_tokens":18,'+
    '"prompt_tokens_details":{"cached_tokens":1}}}\n\ndata: [DONE]\n\n'
  const usage = {inputTokens:14,outputTokens:3,cacheReadTokens:1}
  function attempt(failed) {
    const roles = step===1 ? ['system','user'] : ['system','user','assistant','tool']
    const input = {model,messages:roles.map(role=>({role,content:'test'})),max_tokens:2048,
      stream_options:{include_usage:true},tools:[{type:'function',function:tool}]}
    const rows = ['PREPARE','SEND','RECEIVE','CHUNK','SETTLE'].map(stage=>row('MODEL',stage))
    const item = {native:{step:String(step)},input,status:failed?'503':'200',rows}
    calls.push(item)
    if (failed) {
      const retryId = randomUUID()
      const failure = {code:'SERVER',status:503,message:'retry once'}
      chunk({type:'finish',reason:{kind:'error',failure}})
      event('llm/retry',{retryId,provider,failure,mode:'normal',retry:1,maxRetries:1,delayMs:0})
      event('llm/retry-started',{retryId,retry:1})
      flush()
      return
    }
    let block
    if (step===1) {
      const id = 'one'
      const name = 'workflow_execute'
      const wire = sse({tool_calls:[{index:0,id,function:{name,arguments:'{'}}]})+
        sse({tool_calls:[{index:0,function:{arguments:'}'}}]},'tool_calls')+end
      item.value = providerReply(Buffer.from(wire))
      row('TOOL','ARGUMENTS')
      block = {type:'tool-call',id,name,arguments:'{}'}
      chunk({type:'block-start',index:0,blockType:block.type})
      for (const argumentsDelta of ['{','}']) chunk({type:'tool-call-delta',index:0,id,name,argumentsDelta})
    } else {
      item.value = providerReply(Buffer.from(sse({content:'答'})+sse({content:'复'},'stop')+end))
      block = {type:'text',text:'答复'}
      chunk({type:'block-start',index:0,blockType:block.type})
      for (const text of ['答','复']) chunk({type:'text-delta',index:0,text})
    }
    chunk({type:'block-end',index:0,block})
    chunk({type:'usage',usage:{...usage}})
    chunk({type:'finish',reason:{kind:step===1?'tool-calls':'stop'}})
    event('assistant/message',{usage,message:{
      id:randomUUID(),source:{kind:'model',provider,model},role:'assistant',content:[block]}})
  }
  row('TRANSFER','RECEIVE')
  row('SESSION','OPEN')
  for (const type of ['agent/inbox/spliced','turn/start','agent/inbox/spliced','step/start','user/message']) event(type)
  event('request/header',{header,reason:'initial'})
  event('request/context',{model,provider})
  flush()
  attempt(true)
  attempt(false)
  event('tool/call')
  flush()
  for (const stage of ['POLICY','ENTER','INPUT']) row('TOOL',stage)
  row('TRANSFER','SEND')
  row('TRANSFER','SETTLE')
  row('TOOL','OUTPUT')
  row('TOOL','RETURN')
  event('tool/result')
  event('step/end')
  step = 2
  event('step/start')
  flush()
  row('TOOL','PRESENT')
  row('TOOL','SETTLE')
  attempt(true)
  attempt(false)
  event('step/end')
  event('turn/end')
  flush()
  row('SESSION','CLOSE')
  row('TRANSFER','SETTLE')
  return {stream,events,calls,verify:()=>verifyNativeSequence(stream,events,calls,{model})}
}

test('visible increments, retries, token counts and tool order independently match the wire at each step',() => {
  sample().verify()
  const find = (e,type) => e.find(row=>row.data.chunk?.type===type).data.chunk
  const swap = (rows,i,j) => { [rows[i],rows[j]] = [rows[j],rows[i]] }
  for (const mutate of [
    ({events}) => { find(events,'text-delta').text = '复' },
    ({events}) => { find(events,'tool-call-delta').argumentsDelta = 'different' },
    ({events}) => { find(events,'usage').usage.cacheReadTokens = 0 },
    ({events}) => { find(events,'finish').reason.kind = 'stop' },
    ({events}) => { events.find(e=>e.type==='request/context').data.model = 'other' },
    ({events}) => { events.find(e=>e.type==='turn/start').data.turn = 2 },
    ({events}) => { events.findLast(e=>e.type==='llm/retry-started').data.step = 1 },
    ({stream}) => { stream.splice(stream.findIndex(r=>r.stage==='FLUSH'),1) },
    ({stream}) => swap(stream,stream.findIndex(r=>r.stage==='PRESENT'),stream.findLastIndex(r=>r.stage==='SEND')),
    ({calls}) => { calls.at(-1).input.messages[0].content = 'other' },
    ({calls}) => { calls[0].input.max_tokens = 100 },
  ]) {
    const next = sample()
    mutate(next)
    assert.throws(next.verify)
  }
})
