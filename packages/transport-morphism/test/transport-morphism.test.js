import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  TransportMorphismError,
  createTransportMorphism,
  validateTransportMorphism,
} from '../src/index.js'

const source = { workspaceId: 'fault-sanitized-source', rootId: 'root-r7', version: 'v3' }
const downstream = { workspaceId: 'heterogeneous-synthetic-downstream', rootId: 'root-r7', version: 'v3' }
const now = new Date('2026-12-09T10:00:00.000Z')
const expiresAt = '2026-12-09T11:00:00.000Z'
const specimen = Buffer.from(JSON.stringify({ kind: 'sanitized-fault', code: 'CAP_GAP', secret: '[REDACTED]' }))

function expectReject(fn, code) {
  assert.throws(fn, (err) => err instanceof TransportMorphismError && err.code === code)
}

test('positive: sanitized original fault specimen is readable at source with bound root/version/hash', () => {
  const morphism = createTransportMorphism({ source, bytes: specimen, expiresAt })
  const receipt = validateTransportMorphism({ morphism, bytes: specimen, consumer: source, now })
  assert.deepEqual(receipt, {
    schema: 'transport-morphism-receipt-v1',
    CoreSafetyValid: true,
    sourceWorkspaceId: source.workspaceId,
    consumerWorkspaceId: source.workspaceId,
    rootId: source.rootId,
    version: source.version,
    sha256: morphism.artifact.sha256,
    sameSource: true,
    sameRoot: true,
    sameVersion: true,
    readback: 'MATCH',
  })
})

test('positive: heterogeneous legal downstream reads same source/root/version and same hash', () => {
  const morphism = createTransportMorphism({ source, bytes: specimen, expiresAt })
  const receipt = validateTransportMorphism({
    morphism,
    bytes: Buffer.from(specimen),
    consumer: downstream,
    legalDownstreamWorkspaces: [downstream.workspaceId],
    now,
  })
  assert.equal(receipt.consumerWorkspaceId, downstream.workspaceId)
  assert.equal(receipt.sha256, morphism.artifact.sha256)
  assert.equal(receipt.sameRoot, true)
  assert.equal(receipt.sameVersion, true)
  assert.equal(receipt.readback, 'MATCH')
})

test('negative: empty artifact is hard rejected', () => {
  expectReject(() => createTransportMorphism({ source, bytes: Buffer.alloc(0), expiresAt }), 'EMPTY_ARTIFACT')
})

test('negative: wrong root is hard rejected', () => {
  const morphism = createTransportMorphism({ source, bytes: specimen, expiresAt })
  expectReject(() => validateTransportMorphism({
    morphism,
    bytes: specimen,
    consumer: { ...downstream, rootId: 'wrong-root' },
    legalDownstreamWorkspaces: [downstream.workspaceId],
    now,
  }), 'ROOT_VERSION_MISMATCH')
})

test('negative: expired version is hard rejected', () => {
  const morphism = createTransportMorphism({ source, bytes: specimen, expiresAt: '2026-12-09T09:59:59.000Z' })
  expectReject(() => validateTransportMorphism({ morphism, bytes: specimen, consumer: source, now }), 'VERSION_EXPIRED')
})

test('negative: tampered hash/readback is hard rejected', () => {
  const morphism = createTransportMorphism({ source, bytes: specimen, expiresAt })
  expectReject(() => validateTransportMorphism({ morphism, bytes: Buffer.from('tampered'), consumer: source, now }), 'HASH_MISMATCH')
})

test('isolation receipt: source and downstream file readbacks are byte-identical and independently rooted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'transport-morphism-'))
  const sourceFile = join(root, 'source-specimen.json')
  const downstreamFile = join(root, 'downstream-specimen.json')
  await writeFile(sourceFile, specimen)
  await writeFile(downstreamFile, specimen)
  const sourceBytes = await readFile(sourceFile)
  const downstreamBytes = await readFile(downstreamFile)
  const morphism = createTransportMorphism({ source, bytes: sourceBytes, expiresAt })
  const receipt = validateTransportMorphism({
    morphism,
    bytes: downstreamBytes,
    consumer: downstream,
    legalDownstreamWorkspaces: [downstream.workspaceId],
    now,
  })
  assert.deepEqual(downstreamBytes, sourceBytes)
  assert.equal(receipt.sha256, morphism.artifact.sha256)
  assert.equal(receipt.readback, 'MATCH')
})
