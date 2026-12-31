---
spec_id: AGENT_CORE_REGISTERED_ORIGINAL_READ_V1
status: accepted
accepted_by: "Owner-delegated Codex maintainer for mayf3 (PR #799)"
accepted_at: "2026-12-31T16:14:33+00:00"
accepted_reviewed_head: cb712f592b7060ff39df8a88dd9396bf7c9e98b6
accepted_reviewed_sha256: 7770985cff2c2de83ce3c9e696909a0ea8e5258ef50b8dd684a6bb6f3763880f
acceptance_review_verdict: PASS
acceptance_authority_basis: >-
  Owner expressly authorized the generic registered-original read for the
  restricted recovery path and delegated R1 contract acceptance following
  independent review. No installation or operational authorization.
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
authority_action: NEW
authoring_base: 2bd4f7984b46768139425f7284c6373a3eeb40cc
scope:
  - optional read of one independently registered immutable original for the bound execution
governed_by:
  - AGENT_CORE_PRODUCT_ARCHITECTURE_V1
  - AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V2
external_authorities: []
supersedes: []
superseded_by: null
owners: [mayf3]
---

# Read the registered original from a bound execution

## 1. Goal

An assigned reader can inspect the exact original without command execution, ambient file access or an address supplied by the caller.

## 2. Scope and non-goals

One optional read selector. No change to the existing required selectors, current-task input, grants, dispatch, recovery budgets, claims, independent retest, submission or acceptance. No installation or new service. This document grants no operational permission.

## 3. Authority and dependencies

CTR-RP-001..003 control all process, assignment and runtime checks. The generic Broker remains the access boundary. CTR-CIB-001..005 remain unchanged and govern only service-owned task input. The trusted installer independently owns object resolution and entitlement. Missing dependencies deny this read.

## 4. Current state

STATE-ROR-001. The installed binding can identify an original independently of the current task body. The task body cannot substitute for that resource.

## 5. Observations

OBS-ROR-001. At the authoring base, static inspection of the assignment profile, assignment relay and native Broker admission shows a pinned reference, version and digest, no registered selector for original content and a shorter startup check than the supported relay inventory.

## 6. Claims and assumptions

CLM-ROR-001 (SUPPORTED). No existing operation at those coordinates implements this read. The independent installation must prove object entitlement, current authority and a byte digest at every use. A descriptor for a collection cannot stand in for the digest of one member.

## 7. Evidence relations

EVD-ROR-001. OBS-ROR-001 supports CLM-ROR-001 only for the cited source. It establishes neither deployment nor availability of a particular reader.

## 8. Decision

DEC-ROR-001. Add a closed, optional LOCAL capability under the existing authenticated parent Broker. Authorization requires the intersection of a valid caller grant, the exact selector, the live assignment and the installation's independent approval for that original. Registration alone grants nothing.

## 9. Contracts

### CTR-ROR-001 · Admission

Register exactly one `workflow_registered_original` with sole operation `read`. Native startup verifies the real registered operation discriminator for this selector and the existing supported selectors, including current task input. Missing, duplicated or malformed declarations fail closed. An installed policy must explicitly select this operation and have a trusted reader. Existing five- and six-selector policies work unchanged. No ordinary, unbound, stale or self-asserted call can access this reader.

### CTR-ROR-002 · Identity and authority

Require the actual parent-established agent and live originating turn, exact current registered assignment, policy, target, installation, version, generation and authorization. Validate the existing caller credential and `workflow.read` grant for `svc-workflow` through the Broker. This grant alone never authorizes external content. The installer must independently authorize this exact subject, resource and operation and supply a read-only provider. Check current binding and permission before retrieval and again before releasing bytes. Reject missing evidence, expiration, withdrawal, changed mapping or method, late result or disconnection. One invocation may perform at most one provider call. No fallback or automatic retry.

### CTR-ROR-003 · Input and output

The only arguments are required `originalId` and optional nonnegative integral UTF-8 byte `offset` (default zero). The ID must exactly equal the independently registered opaque target reference. Reject path syntax, unknown fields, self-selected authority, version, digest, command or destination. The trusted provider receives only installation-owned coordinates. It returns the exact original ID, positive version, lower-case SHA-256 and well-formed nonempty UTF-8 text, at most 4 MiB. Reject any identity mismatch, malformed or extra field, or digest mismatch over the complete unmodified bytes before any slice is released. No text normalization, summary or substitute.

Return only `originalId, version, sha256, text, offset, nextOffset, totalBytes`. Use a maximum 32 KiB UTF-8 page, cutting only between code points. Reject offsets outside the original or inside a code point. `nextOffset` is the next unread byte or null exactly at completion. Each page requires a fresh authorized read of the same binding. No read conveys an acceptance or permission to write. Treat content as untrusted data.

### CTR-ROR-004 · Failure and audit

Reject with bounded structured errors without provider messages, text, credential or location. Reuse the assignment's existing request and result evidence with digests and coordinates only. Do not add body persistence, a new ledger or a completion inference. A failed read cannot establish absence, non-execution, positive retest or a delivery outcome.

## 10. Acceptance

|ID|Contracts|Method and environment|Evidence and expected result|Failure|
|---|---|---|---|---|
|ACC-ROR-001|CTR-ROR-001|Offline real manifest registration, loader fixtures, legacy and opt-in profiles|One read selector and exact discriminator, legacy still selectable, missing or corrupted registration denied|Incorrect selector or silent fallback|
|ACC-ROR-002|CTR-ROR-002, CTR-ROR-004|Isolated parent RPC, Broker, controlled identity and independent provider|Record retrieval counts and replies. Eligible bound read succeeds. Wrong turn, missing grant, withdrawal, stamp or provider drift and late replies never release bytes|Leak, retry, write or self-authorization|
|ACC-ROR-003|CTR-ROR-003, CTR-ROR-004|Offline byte and wire tests|Reassemble a multibyte sample exactly. Check pagination, action counts, redacted errors and receipts. Reject unsafe IDs, injected fields, wrong version or hash, oversized or malformed text and invalid offsets|Truncation, substituted bytes, holder bypass or false outcome|

## 11. Alternatives

Reading arbitrary files or letting task text name a destination would make object authorization depend on the caller. Overloading current input would violate the existing service protocol.

## 12. Compatibility and rollback

No schema or grant change. Withdraw the optional selector through the existing installation authority, reconcile in-flight calls, retain evidence and restore the matching pre-change package with the original policy. Never switch an enrolled assignment to an unrestricted fallback.

## 13. Open questions

None for the source contract. An installed, independently authorized provider and real end-to-end behavior require separate evidence.
