import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPageStore } from '../../src/workflow-trace-reader/pages.js'
import { packObject } from '../../../broker/src/capabilities/workflow/trace-wire/objects.js'
import { CHUNK_BYTES, hash } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { verifyMembers, verifyMemberOrder } from '../../src/workflow-trace-reader/snapshots.js'
import { inlineBytes, objectVerifier } from '../../src/workflow-trace-reader/content.js'

function pack(bytes, inline = true) {
  return packObject({ objectId: randomUUID(), sourceVersion: '1', stage: 'OUTPUT',
    mediaType: 'application/octet-stream', classification: 'CONTROLLED', expiresAt: String(Date.now() + 60000) }, bytes, inline)
}

test('parsed pages are immutable, bounded to the last three lookups and invalid after close', t => {
  const dir = mkdtempSync(join(tmpdir(),'trace-page-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const store = openPageStore(dir,1024)
  t.after(()=>store.close())
  const row = {items:[{value:'first'}]}
  const id = store.put(row)
  row.items[0].value = 'changed'
  const page = store.read(id)
  assert.equal(page.items[0].value,'first')
  assert.throws(()=>{ page.items[0].value = 'second' })
  assert.equal(store.read(id),page)
  for (let i=0;i<3;i++) store.read(store.put({index:i}))
  assert.notEqual(store.read(id),page)
  assert.deepEqual(store.read(id),page)
  assert.deepEqual(readdirSync(dir),[])
  store.close()
  assert.throws(()=>store.read(id),/SNAPSHOT_EXPIRED/)
})

test('arbitrary tool bytes including empty results have an exact length, ordered chunks and an overall digest', () => {
  const raw = randomBytes(CHUNK_BYTES * 4 + 3)
  const object = pack(raw)
  assert.equal(object.chunkMap.length, 5)
  assert.deepEqual(inlineBytes(object), raw)
  assert.equal(inlineBytes(pack(Buffer.alloc(0))).length, 0)
  const ref = pack(raw, false)
  const reader = objectVerifier(ref, Date.now())
  reader.add(object.chunkMap[0])
  assert.throws(() => reader.finish(), /INTERRUPTED/)
  assert.throws(() => reader.add(object.chunkMap[2]))
  object.chunkMap[0].data = randomBytes(CHUNK_BYTES).toString('base64url')
  assert.throws(() => inlineBytes(object), /DIGEST_MISMATCH/)
  assert.throws(() => objectVerifier(ref, Number(ref.expiresAt)), /EXPIRED/)
})

test('numeric ordinals distinguish multi-member records, missing tails and a declared empty stream', () => {
  const part = { streamId: 'audit', writerEpoch: '1', firstSeq: '1', lastSeq: '0', count: '0', membersDigest: hash([]) }
  verifyMembers([], part)
  const entries = []
  for (let seq = 1; seq <= 12; seq++) {
    for (const item of [0, 1]) {
      const eventKey = ['core', 'audit', '1', String(seq), String(item)]
      verifyMemberOrder({ eventKey }, entries.length, entries.at(-1)?.[0], part)
      entries.push([eventKey, hash(eventKey)])
    }
  }
  const full = { ...part, count: '24', lastSeq: '12', membersDigest: hash(entries) }
  verifyMembers(entries, full)
  assert.throws(() => verifyMembers(entries.slice(0, -1), full))
  assert.throws(() => verifyMemberOrder({ eventKey: entries[3][0] }, 1, entries[0][0], full))
  entries.reverse()
  assert.throws(() => verifyMembers(entries, full))
})
