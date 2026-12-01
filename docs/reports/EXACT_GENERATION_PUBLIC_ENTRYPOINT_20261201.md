# Exact-generation public recovery entrypoint correction

Date: 2026-12-01
Carrier base: `397bb4025bed96f7dda69b077422fd86d5fe9c00`
Branch: `codex/workflow-g11-public-entrypoint-20261201`

## Scope and authority

This source-only patch corrects two connected entrypoints. It removes a duplicate
Router service property selecting the private registry helper instead of the
existing guarded recovery function, and adapts its existing authenticated HTTP
consumer to that function. The user authorized direct fixes; the task owner
explicitly included these files, focused fixtures and this record.

The accepted authority is
`docs/specs/AGENT_PROCESS_LIFECYCLE_HARDENING_V4.md`, particularly C015–C016
and C024–C026: exact termination evidence, exact ownership identity, real-exit/
cleanup ordering and retained UNKNOWN responsibility. Repository AGENTS/local
governance was consulted. This bounded correction reuses those requirements.
The guard, registry internal cleanup, reconciliation authority, safe-recovery
callback, authentication and exact two-field HTTP body checks are unchanged.
Independent Lean/binding work belongs to `formal/recovery/`, outside this patch.

## Confirmed defects and corrections

In `packages/agent-router/src/index.js`, the same service object first defined
the guarded wrapper (base lines 420–426), then redefined that name as
`registry.operatorExactGenerationRecovery` (494–495). JavaScript selected the
latter. Deleting those final two lines restores the existing wrapper. The private
registry helper and its internal CAS/cleanup paths remain available. The separate
safe-recovery callback (295–302) already called the guard directly.

The actual public-service baseline shows the precise consequence: a matching
live REAP slot was reported cleared and changed REAP → EMPTY in memory. The
durable UNKNOWN fence stayed active; there was still one fake child. This is
evidence of incorrectly selected registry cleanup, **not** a durable fence bypass
or successful replacement spawn. The fixed public call rejects
LIVE_GENERATION_OWNERSHIP, preserving the same slot and durable bytes.

Deleting the shadow alone exposed the direct consumer mismatch. The HTTP adapter
passed `{agentId, generation, principal}`; the guarded function requires exactly
`agentId, generation`. Authenticated recovery therefore returned 500/INTERNAL_ERROR,
including with valid proof. The adapter now passes the closed two-key request
and supplies an audit callback as the second argument. The callback adds the
principal obtained solely from existing configured Bearer authentication. The
request body cannot provide that identity. Guard events and final refusal reasons
are logged with the trusted principal.

The adapter awaits the guard, including real ensureRunning, and requires
`result === 'recovered'` before returning the existing plain JSON shape
`{agentId, generation, cleared, audit}`. Internal AgentProcess objects never
enter JSON serialization. Clearing an old fence followed by another fence's or a
disabled-Agent's startup refusal remains a refusal. Audit retains both the
earlier fence_cleared event and the subsequent internal refusal code.

## Existing wire evidence

No separate accepted schema for this exact management endpoint was found in the
consulted sources. Compatibility shape/status classes come from existing
implementation and consumer tests; they are not presented as new contract text:

- Base `packages/agent-router/src/process-registry.js` 455–486 builds audit and
  returns `{agentId, generation, cleared, audit}`.
- Base `packages/product-api/src/index.js` 305 and 432–435 directly forwards
  that return value as the HTTP response.
- Base `packages/product-api/test/api.test.js` 219–265 pins configured principal,
  singleton input, 401/400 and deterministic conflict 409. The consumer stub is
  adapted to the actual guarded internal result, retaining the HTTP shape.
- Existing status/envelope code (127–136 and 442–453) is unchanged. Only this
  route translates internal guard/startup codes to its existing wire categories.

| Internal reason | Existing wire category | HTTP |
| --- | --- | --- |
| INVALID_RECOVERY_REQUEST | VALIDATION_ERROR | 400 |
| RECOVERY_RECORD_NOT_FOUND, LIVE_GENERATION_OWNERSHIP, TERMINATION_PROOF_UNAVAILABLE | EXACT_GENERATION_FENCE_MISMATCH | 409 |
| FENCE_CAS_FAILED | EXACT_GENERATION_CAS_CONFLICT | 409 |
| AGENT_PROCESS_TURN_FENCED, AGENT_PROCESS_REAPING, AGENT_DISABLED | EXACT_GENERATION_FENCE_MISMATCH | 409 |
| AGENT_PROCESS_DRAINING, AGENT_PROCESS_RECOVERY_STARTUP_BLOCKED | MANAGEMENT_UNAVAILABLE | 503 |

The original message is retained, the original error becomes the cause, and the
original internal code is recorded in audit. Existing named transport errors keep
their handling. Unexpected failures remain 500/INTERNAL_ERROR.

## Actual verification

Fixtures construct actual Router apply, the published service object, real
reconciliation Store, AgentProcess/parser/registry and Product API apply. A fake
Cordis context supplies services/effects. The existing in-memory fake child
supplies initialize/exit events. No DSH process, model, prompt or tool runs.
HTTP uses a new loopback ephemeral port, fixture credentials and temporary data.
Disposal exits fake children, releases effects and removes temporary state.

The known-Agent issuance setup explicitly includes the historical Store's
unrelated missing evictedRanges initializer. It is a test precondition, not a fix
or a claim of whole-application health. Valid-proof cases supply authoritative
input facts via actual Store operations and fake real-exit events; they do not
independently establish the whole automatic REAP protocol.

| Run | Result | Exit |
| --- | --- | --- |
| Original public service, six identical focused assertions | 0/6, expected RED | 1 |
| Public service after deleting shadow | 6/6 | 0 |
| Fixed Router, original HTTP consumer | 1/5, expected RED | 1 |
| Fixed HTTP adapter, same assertions | 5/5 | 0 |
| Final service + authenticated HTTP + direct API consumer | 21/21 | 0 |

The final run used Node v26.7.0 on macOS. Its V8 observations bind 73 loaded files,
hashed before and after execution with zero missing/changed inputs. The JSON
receipt records commands, versions, hashes, exit codes and preimages. Full
semantic RED/GREEN logs are archived under
`docs/reports/evidence/exact-generation-public-entrypoint-20261201/`.

Assertions cover live REAP and unchanged durable bytes; missing termination;
exact generation/two-key input; valid proof/one fake replacement; other-generation
fences; disabled-Agent startup; trusted HTTP identity; JSON-safe success; error
categories; and incomplete result rejection. A direct consumer test intentionally
returns a cyclic internal process object to confirm it is never serialized.

Reproduce with dependencies available:

```sh
node --test --test-reporter=tap --test-timeout=10000 \
  packages/agent-router/test/operator-public-entrypoint.test.js \
  packages/product-api/test/operator-recovery-public.test.js \
  packages/product-api/test/api.test.js
```

Observed runtime external packages were @deepseek-ai/schemastery 3.18.1,
@deepseek-ai/cosmokit 1.8.2 and croner 10.0.1. Schemastery's declared dependency
@standard-schema/spec was not loaded at runtime by this suite, but a complete
installation lock must include its dependency closure. macOS tests read installed
code-only dependencies via temporary local worktree symlinks, removed before
commit. Clean Linux dependency provisioning belongs to separate integration work;
a checkout alone is not represented as sufficient. No lower Node version was
tested.

Two setup problems are excluded from semantic RED evidence: the initial HTTP
attempt could not import croner and entered no fixture; the first combined run
passed 21 tests but omitted nested cosmokit from the prehash inventory. The
inventory was corrected and the combined run repeated with all 73 inputs bound.
Intermediate setup logs remain in task scratch.

## Installed versus carrier provenance and limits

Installed entrypoints were read, never written. Relevant recovery/auth/body/
response blocks match, but neither whole file is byte-identical:

- Router: carrier SHA256
  `66460aa6585fec680de5a4df1bb962cf314a5bcb6f2a1e7fd375214dd9216cc5`;
  installed `a5dd0fbccb10889d450256381764f31a88433632a393b8b3b29eb35779e3db36`.
  Installed additionally passes reportRecoveryIngressFailure into ingress delivery.
- Product API: carrier SHA256
  `2acb2074da9bc31373f110c6f728f7554baf754edaa87ea0b90aa4f5b377e616`;
  installed `8ee4edaa232f46036b91ce3abc867dab21885d001efa72c1fb3b4a1a42852813`.
  Installed additionally contains the internal due-wake route.

Both full preimage diffs are archived. The installed additions were not copied
over, removed or independently tested by this carrier patch. The historical
carrier has other known unrelated test/projection differences and remains a patch
transport, not a release-equivalent whole package. No original checkout, installed
source, production data or running service changed.

These hashes and executable fixtures bind the observed delta to specific bytes.
They are not a Lean refinement proof, complete runtime proof, or unconditional
unattended/wall-clock recovery guarantee.
