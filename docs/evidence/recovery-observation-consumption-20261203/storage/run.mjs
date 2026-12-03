// Offline round-trip check using fixed B Git blobs. No listener, Router or remote peer.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const B = '372d5896d130812ec265e7097b62c63f55d4c536'
const root = fileURLToPath(new URL('../../../../', import.meta.url))
const base = 'packages/notification-ingress/'
const check = process.argv.slice(2)
assert.ok(check.length === 0 || (check.length === 1 && check[0] === '--check'))
assert.equal(process.version, 'v25.6.1', 'Run the pinned Node v25.6.1 binary')

const work = mkdtempSync(join(tmpdir(), 'ingress-text-roundtrip-'))
const digest = data => createHash('sha256').update(data).digest('hex')

try {
  const sources = {}
  for (const file of ['package.json','src/idempotency.js','src/idempotency-record.js',
                      'src/idempotency-persistence.js','src/wire-response.js']) {
    const path = base + file
    const bytes = execFileSync('git', ['--no-replace-objects', '-C', root, 'cat-file', 'blob', B + ':' + path])
    sources[path] = digest(bytes)
    writeFileSync(join(work,file.split('/').at(-1)),bytes)
  }
  const load = file => import(pathToFileURL(join(work,file)).href)
  const { NotificationIdempotencyStore, canonicalPayloadHash } = await load('idempotency.js')
  const { validateDeliverBody } = await load('wire-response.js')
  const samples = []
  for (const [name, requestId] of [['ascii','notice01'], ['chinese','例行通知']]) {
    const opts = {
      storeFile: join(work,name,'idempotency.json'), sweepIntervalMs: 0,
      now: () => '2026-12-03T00:00:00.000Z', clockMs: () => Date.UTC(2026,11,3),
    }
    const body = validateDeliverBody({requestId,agentId:'agt_example',sessionMode:'main',message:'hello'})
    const callerPrincipalId = 'fixture-caller'
    const store = new NotificationIdempotencyStore(opts)
    const result = await store.reserve({callerPrincipalId, requestId:body.requestId, payloadHash:canonicalPayloadHash(body)})
    const memory = store.lookup(callerPrincipalId,requestId)
    assert.equal(result.outcome,'new')
    assert.equal(memory.state,'reserved')
    const serialized = store.serializeDocument()
    const expected = Buffer.from(serialized,'utf8')
    const actual = readFileSync(opts.storeFile)
    store.stop()
    assert.deepEqual(actual,expected.subarray(0,serialized.length))
    let persistedState = null
    let validJson = false
    try {
      const document = JSON.parse(actual.toString('utf8'))
      validJson = true
      persistedState = document.records[callerPrincipalId]?.[requestId]?.state ?? null
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
    let reopenedState = null, reopenedMatches = false, reopenedError = null
    try {
      const reopened = new NotificationIdempotencyStore(opts)
      try {
        const row = reopened.lookup(callerPrincipalId,requestId)
        reopenedState = row?.state ?? null
        reopenedMatches = row?.requestId === requestId && row.callerPrincipalId === callerPrincipalId
      } finally {
        reopened.stop()
      }
    } catch (error) {
      if (error.code !== 'IDEMPOTENCY_STORE_CORRUPT') throw error
      reopenedError = error.code
    }
    samples.push({
      name,requestId,reserve:result.outcome,ramBeforeReopen:memory.state,
      serializedUtf16Units:serialized.length,serializedUtf8Bytes:expected.length,fileBytes:actual.length,
      fullUtf8BytesMatch:actual.equals(expected),missingTailBytes:expected.length-actual.length,
      fileJsonValid:validJson,persistedState,reopenedMatches,reopenedState,reopenedError,
    })
  }
  const result = {
    revision:B,node:process.version,sources,
    sourceSequence:'idempotency-persistence.js:94–109 serialize, mkdir, open EXCL, write UTF-8, ftruncate to serialized.length, fsync file, close, rename, open parent, attempt fsync parent, close',
    scope:'Temporary local files. Sender, network, service startup, power failure and directory-sync errors were not exercised.',
    requirement:'C-IDM-003/004/010a require a durable readable reservation and same-key restart recovery. This checks the B representation at the storage boundary.',
    affectedRefinement:'IngressComposition.crash_windows_merge assumes restart can load the retained reserved/inFlight key. The Chinese sample fails before migration. This does not demonstrate a second Router call.',
    samples,
  }
  if (check.length > 0) {
    assert.deepEqual(result,JSON.parse(readFileSync(new URL('verification.json',import.meta.url),'utf8')))
  }
  console.log(JSON.stringify(result,null,2))
} finally {
  rmSync(work,{recursive:true,force:true})
}
