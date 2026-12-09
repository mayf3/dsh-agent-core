import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  CONTROL_PLANE_MAX_BYTES_DEFAULT,
  CONTROL_PLANE_REFERENCE_FIELDS,
  TransportMorphismError,
  createArtifactExchange,
  createTransportMorphism,
  validateControlPlaneReference,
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

// ---------------------------------------------------------------------------
// Control-plane thinning + content-addressed artifact exchange contracts.
// ---------------------------------------------------------------------------

const exchangeSource = {
  workspaceId: 'wb-source-zone',
  rootInstanceId: 'root-instance-57',
  rootVisitId: 'visit-12',
}

test('exchange: put issues a thin reference and cross-zone get reads back byte-identical', () => {
  const exchange = createArtifactExchange()
  const ref = exchange.putArtifact({
    artifactId: 'episode-ep57-source',
    source: exchangeSource,
    version: 'v3',
    bytes: specimen,
    mediaType: 'application/json',
    expiresAt,
  })
  // The reference only carries allowlisted lightweight fields.
  assert.deepEqual(
    Object.keys(ref).sort(),
    [...CONTROL_PLANE_REFERENCE_FIELDS].sort(),
  )
  const canonical = validateControlPlaneReference(ref)
  assert.ok(canonical.bytes <= CONTROL_PLANE_MAX_BYTES_DEFAULT)
  // Cross-zone consumer bound to the same root instance reads back the exact bytes.
  const out = exchange.getArtifact(ref, {
    consumer: { workspaceId: 'wb-other-zone', rootInstanceId: exchangeSource.rootInstanceId, version: 'v3' },
    now,
  })
  assert.equal(Buffer.compare(out.bytes, specimen), 0)
  assert.equal(out.sha256, ref.sha256)
  assert.equal(out.sizeBytes, specimen.length)
  assert.equal(out.readback, 'MATCH')
})

test('exchange: inline body smuggled into the control plane is hard rejected', () => {
  const exchange = createArtifactExchange()
  const ref = exchange.putArtifact({
    artifactId: 'episode-ep57-source',
    source: exchangeSource,
    version: 'v3',
    bytes: specimen,
    mediaType: 'application/json',
    expiresAt,
  })
  // Top-level inline body.
  expectReject(() => validateControlPlaneReference({ ...ref, body: 'large document body' }), 'INLINE_BODY_FORBIDDEN')
  // Inline base64 payload.
  expectReject(() => validateControlPlaneReference({ ...ref, bodyBase64: specimen.toString('base64') }), 'INLINE_BODY_FORBIDDEN')
  // Nested smuggle inside an allowlisted field is still caught.
  expectReject(
    () => validateControlPlaneReference({ ...ref, mediaType: { nested: { content: 'inline' } } }),
    'INLINE_BODY_FORBIDDEN',
  )
  // The exchange read path enforces the same contract.
  expectReject(
    () => exchange.getArtifact({ ...ref, body: 'smuggled' }, { consumer: { rootInstanceId: exchangeSource.rootInstanceId, version: 'v3' }, now }),
    'INLINE_BODY_FORBIDDEN',
  )
})

test('exchange: control-plane payload over the size bound is hard rejected', () => {
  const exchange = createArtifactExchange()
  const ref = exchange.putArtifact({
    artifactId: 'episode-ep57-source',
    source: exchangeSource,
    version: 'v3',
    bytes: specimen,
    mediaType: 'application/json',
    expiresAt,
  })
  // Oversized allowed field breaches the default 4096-byte bound.
  const bloated = { ...ref, mediaType: 'x'.repeat(6000) }
  expectReject(() => validateControlPlaneReference(bloated), 'CONTROL_PLANE_PAYLOAD_TOO_LARGE')
  // The bound is configurable and strictly enforced.
  expectReject(() => validateControlPlaneReference(ref, { maxBytes: 16 }), 'CONTROL_PLANE_PAYLOAD_TOO_LARGE')
  expectReject(
    () => exchange.getArtifact(bloated, { consumer: { rootInstanceId: exchangeSource.rootInstanceId, version: 'v3' }, now }),
    'CONTROL_PLANE_PAYLOAD_TOO_LARGE',
  )
})

test('exchange: unknown fields are not allowed on the control plane', () => {
  const exchange = createArtifactExchange()
  const ref = exchange.putArtifact({
    artifactId: 'episode-ep57-source',
    source: exchangeSource,
    version: 'v3',
    bytes: specimen,
    mediaType: 'application/json',
    expiresAt,
  })
  expectReject(() => validateControlPlaneReference({ ...ref, freeText: 'narrative body' }), 'CONTROL_PLANE_FIELD_NOT_ALLOWED')
})

test('exchange: empty artifact is hard rejected at put', () => {
  const exchange = createArtifactExchange()
  expectReject(
    () => exchange.putArtifact({
      artifactId: 'episode-ep57-empty',
      source: exchangeSource,
      version: 'v3',
      bytes: Buffer.alloc(0),
      mediaType: 'application/json',
      expiresAt,
    }),
    'EMPTY_ARTIFACT',
  )
})

test('exchange: cross-root-instance read is hard rejected', () => {
  const exchange = createArtifactExchange()
  const ref = exchange.putArtifact({
    artifactId: 'episode-ep57-source',
    source: exchangeSource,
    version: 'v3',
    bytes: specimen,
    mediaType: 'application/json',
    expiresAt,
  })
  expectReject(
    () => exchange.getArtifact(ref, {
      consumer: { workspaceId: 'wb-other-zone', rootInstanceId: 'root-instance-other', version: 'v3' },
      now,
    }),
    'ROOT_MISMATCH',
  )
})

test('exchange: stale version reference is hard rejected', () => {
  const exchange = createArtifactExchange()
  const ref = exchange.putArtifact({
    artifactId: 'episode-ep57-source',
    source: exchangeSource,
    version: 'v3',
    bytes: specimen,
    mediaType: 'application/json',
    expiresAt,
  })
  expectReject(
    () => exchange.getArtifact(ref, {
      consumer: { workspaceId: 'wb-other-zone', rootInstanceId: exchangeSource.rootInstanceId, version: 'v2' },
      now,
    }),
    'VERSION_MISMATCH',
  )
})

test('exchange: expired version is hard rejected at get', () => {
  const exchange = createArtifactExchange()
  const ref = exchange.putArtifact({
    artifactId: 'episode-ep57-source',
    source: exchangeSource,
    version: 'v3',
    bytes: specimen,
    mediaType: 'application/json',
    expiresAt: '2026-12-09T09:59:59.000Z',
  })
  expectReject(
    () => exchange.getArtifact(ref, {
      consumer: { workspaceId: 'wb-other-zone', rootInstanceId: exchangeSource.rootInstanceId, version: 'v3' },
      now,
    }),
    'VERSION_EXPIRED',
  )
})

test('exchange: tampered store content is hard rejected on readback', () => {
  const exchange = createArtifactExchange()
  const ref = exchange.putArtifact({
    artifactId: 'episode-ep57-source',
    source: exchangeSource,
    version: 'v3',
    bytes: specimen,
    mediaType: 'application/json',
    expiresAt,
  })
  // Simulate corruption inside the content-addressed area.
  const entry = exchange.entries.get(ref.sha256)
  entry.bytes = Buffer.from('tampered-after-put')
  expectReject(
    () => exchange.getArtifact(ref, {
      consumer: { workspaceId: 'wb-other-zone', rootInstanceId: exchangeSource.rootInstanceId, version: 'v3' },
      now,
    }),
    'HASH_MISMATCH',
  )
})

test('exchange: unknown digest reference is hard rejected', () => {
  const exchange = createArtifactExchange()
  const ref = exchange.putArtifact({
    artifactId: 'episode-ep57-source',
    source: exchangeSource,
    version: 'v3',
    bytes: specimen,
    mediaType: 'application/json',
    expiresAt,
  })
  expectReject(
    () => exchange.getArtifact(
      { ...ref, sha256: '0'.repeat(64) },
      { consumer: { workspaceId: 'wb-other-zone', rootInstanceId: exchangeSource.rootInstanceId, version: 'v3' }, now },
    ),
    'ARTIFACT_NOT_FOUND',
  )
})
