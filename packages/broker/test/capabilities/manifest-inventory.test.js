import test from 'node:test'
import assert from 'node:assert/strict'

import { validateManifest } from '../../src/schema.js'
import { buildToolDefinition } from '../../src/registry.js'
import { targets } from '../../src/targets.js'
import { manifest as calculatorManifest } from '../../src/calculator.manifest.js'
import * as allCapabilityExports from '../../src/capabilities/manifests.js'
import { manifests as forumManifests } from '../../src/capabilities/forum.js'
import { manifests as workflowManifests } from '../../src/capabilities/workflow/index.js'
import { manifests as workflowHumanPrincipalProjectionManifests } from '../../src/capabilities/workflow/human-principal-projection.js'
import { manifests as okrManifests } from '../../src/capabilities/okr.js'

// ─── Schema: bounded Forum/Workflow/OKR inventory is valid ──────────────────
// Includes the exact Human projection LOCAL capability from
// AGENT_CORE_WORKFLOW_HUMAN_PRINCIPAL_PROJECTION_V0.

test('schema: all 24 bounded inventory manifests validate', () => {
  const all = [...forumManifests, ...workflowManifests, ...workflowHumanPrincipalProjectionManifests, ...okrManifests]
  assert.equal(all.length, 24)
  for (const manifest of all) {
    const res = validateManifest(manifest)
    assert.equal(res.ok, true, `${manifest.id}: ${res.errors?.join('; ')}`)
  }
  // every http op pins a known target and declares its scopes
  for (const manifest of all) {
    for (const op of manifest.operations) {
      if (!op.http) continue
      assert.ok(targets.some((t) => t.targetId === op.http.target), `${manifest.id}: unknown target`)
      assert.ok(manifest.requiredScopes.length > 0, `${manifest.id}: missing requiredScopes`)
      assert.ok(['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(op.http.method), `${manifest.id}: bad method`)
    }
  }
})

test('schema: every built-in capability manifest (including external.calculator) validates and builds tool definitions', () => {
  const collected = [calculatorManifest]
  for (const value of Object.values(allCapabilityExports)) {
    if (Array.isArray(value)) collected.push(...value)
    else if (value && typeof value === 'object' && typeof value.id === 'string') collected.push(value)
  }
  assert.ok(collected.length >= 70, `expected >= 70 manifests, got ${collected.length}`)
  for (const manifest of collected) {
    const res = validateManifest(manifest)
    assert.equal(res.ok, true, `${manifest?.id}: ${res.errors?.join('; ')}`)
    assert.doesNotThrow(() => buildToolDefinition({ manifest, handlers: {} }), `${manifest?.id}: buildToolDefinition threw`)
  }
})
