import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { once } from 'node:events'
import { connected } from '../../../../examples/workflow-trace/lab.mjs'

test('the control descriptor and the separate data connection must each outlive the final check',async () => {
  for (const fault of ['read','write','control','data','EOF','error','process']) {
    let active = true
    const [read,write,control,data] = Array.from({length:4},()=>new PassThrough())
    const available = connected(()=>active,{read:[read],write:[write],duplex:[control,data]})
    assert.equal(available(),true)
    if (fault === 'process') active = false
    else if (fault === 'error') data.emit('error',new Error('disconnect'))
    else if (fault === 'EOF') {
      const done = once(data,'end')
      data.resume()
      data.end()
      await done
    } else ({read,write,control,data})[fault].destroy()
    assert.equal(available(),false,fault)
    active = true
    assert.equal(available(),false,fault)
    for (const stream of [read,write,control,data]) stream.destroy()
  }
})
