---
spec_id: AGENT_CORE_OWNER_INQUIRY_V1
status: accepted
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
scope:
  - dedicated Personal service inquiry for one reviewed card and one registered Agent
  - materials-only delegation, single admission and original result
governed_by:
  - AGENT_CORE_PRODUCT_ARCHITECTURE_V1
  - AGENT_WORKSPACE_SESSION_MODEL_V3
  - AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V1
external_authorities: []
pending_external_dependencies:
  - repository: mayf3/auth-service
    proposal: AUTH_SERVICE_OWNER_INQUIRY_V1
    baseline: c894f1ff26aba3dc36464cd07bcf4d24f14216d7
    status: pending_independent_acceptance
supersedes: []
superseded_by: null
owners:
  - mayf3
accepted_by: "Root coordinator under explicit owner delegation for this paired P0 only"
accepted_at: "2026-12-19T13:39:45+00:00"
accepted_reviewed_spec_commit: "c4fd6a6d3f706d1abe3306589be2fd5be1eff79c"
accepted_reviewed_spec_sha256: "2a85b8253b8c3570c0a4f6ba6ab777e0666f8cc7d1182d031dea1afaa814a9e6"
acceptance_review_verdict: ACCEPT
---

**Accepted under explicit, bounded owner delegation on 2026-12-19.**
The independent paired reviewer (project_types) recommended ACCEPT for
`c4fd6a6d3f706d1abe3306589be2fd5be1eff79c` on
`02231e655116f5c871faddac63227a4ee6dd0d7f` and for
`mayf3/auth-service` at `8b4fd175fd448b3b5b9f8455694c5ef8c1c608a4`.
The review covered authority, caller isolation, single consumption, confinement,
reply attribution, revocation, and all six acceptance mappings. No open blockers.
Count actual inference calls and native turns independently during verification.
The PR records final-head verification. The proposal below is retained as
reviewed, including its historical pending statements. Only the accepted
pair on both main branches can authorize implementation. This lifecycle
decision does not provision credentials, activate services or execute work.

# One card, one materials-only inquiry

## 1. Goal

Personal can ask the appointed Agent to check a reviewed packet and recover the answer to that exact inquiry. The operator can tell what was submitted, who answered, which evidence was available and what remains uncertain. This proposal grants no implementation, deployment or live inquiry permission.

## 2. Scope and non-goals

One dedicated SERVICE, one explicit delegation, one registered target, one fresh non-main trajectory, at most one native turn. Personal owns selection, redaction, consent, card freshness, source labels, report parsing and display. Core owns independent admission, execution restrictions and receipt association. The target gets no project, history, device, network or tool access through this operation. Ordinary private runtime bookkeeping and the approved inference transport remain necessary.

No automatic assignment, discovery, retries, continuation, business acceptance, card update, Workflow command, publishing, new Agent, second Workspace, second Router, or changes to the existing MCP, website, messaging and scheduling contracts.

## 3. Authority and dependencies

The [architecture](../AGENT_CORE_PRODUCT_ARCHITECTURE_V1.md), [D-008](../decisions/AGENT_WORKSPACE_SESSION_MODEL_V3.md) §§7, 12–13, 16–17, 22 and 29, and [trusted native tool policy](AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V1.md) §§2–5 apply at Core base `02231e655116f5c871faddac63227a4ee6dd0d7f`. The dedicated operation opts into the existing process policy and delegation model. [MCP conversation](DSH_MCP_NATIVE_CONVERSATION_V1.md) §§2–3 and [website inquiry](WEBSITE_HUMAN_WORKFLOW_INQUIRY_V1.md) retain their existing callers and authority.

The separate `mayf3/auth-service` proposal `AUTH_SERVICE_OWNER_INQUIRY_V1` is coordinated against base `c894f1ff26aba3dc36464cd07bcf4d24f14216d7`. That base pins the design input only. No external grant or accepted counterpart is asserted. Record both reviewed candidate revisions, independent acceptances and merged revisions in the paired review record. Both accepted contracts on their authority branches and a compatibility review are prerequisites for implementation. Auth owns issuance. Changes required in DSH or Personal require their own authority. Each live installation and assignment requires a separate operation mandate.

| Preflight at Core base | Route |
|---|---|
| Proposed owner and decision | Core, new dedicated Personal service operation |
| Authority, plan, assurance | NEW, BRIEF, CONTROLLED. Docs first |
| Load-bearing gap | Existing surfaces do not authorize this caller, one-use scope or isolated input. No reuse of their grants |
| Allowed now | Isolated proposal and index for independent review. No implementation, merge, provisioning or live operation |

## 4. Current State

**STATE-OI-001**. In the Core source tree at the base above, inspected 2026-12-19 UTC, the standard entry lacks a Personal inquiry mount and does not supply a trusted policy resolver. Basis is OBS-OI-001 and CLM-OI-001. No installed process was inspected.

## 5. Observations

**OBS-OI-001**. Direct source inspection in that checkout on 2026-12-19 UTC found the options passed to composition in [entry.js](../../packages/production-runtime/src/entry.js#L100), the optional resolver in [compose.js](../../packages/production-runtime/src/compose.js#L305), and removal of caller policy fields in [process-registry-native-policy.js](../../packages/agent-router/src/process-registry-native-policy.js#L5). [Native conversation authorization](../../packages/product-api/src/conversation/auth.js#L15) validates one client and one target.

## 6. Claims and assumptions

**CLM-OI-001**. SUPPORTED by EVD-OI-001. A role description or a new session alone cannot enforce this operation. There is no contrary evidence in the inspected paths. Installed DSH support and actual production grants remain unverified.

## 7. Evidence relations

**EVD-OI-001**. OBS-OI-001 SUPPORTS CLM-OI-001 and STATE-OI-001 at the cited Core base, source checkout, 2026-12-19 UTC. The entry and resolver paths establish the configuration boundary. They cannot establish live execution or restoration.

## 8. Decisions

**DEC-OI-001**. Proposed for the repository owner. Make this an explicit delegated operation with a separate audience and one-use authorization. Keep the target's real identity and ordinary workspace mapping. The controlled execution window limits tools and input. A new trajectory alone would retain the Agent's ordinary capabilities (ALT-OI-001).

## 9. Contracts

### CTR-OI-001 — Dedicated authority

Core MUST keep the surface disabled by default. Only trusted startup composition MAY select a private, owner-controlled, regular configuration file. Reject symlinks, group or world access, unknown fields, ambiguity and unavailable state. Reload and check the current configuration for every operation. Require the dedicated issuer, Auth origin, SERVICE subject and client, allowed operations, enabled target Agent and canonical Principal, a non-reusable grant ID, a unique authorization revision, the five fields in CTR-OI-002, and a fixed `result_until` later than `expires_at`. Both deadlines are exclusive UTC Unix millisecond integers. The record is provisioned out of band. No public API creates, edits or renews it.

Personal MUST use a dedicated service credential over direct IPv4 loopback HTTP Basic. Core MUST verify it on each call via the configured HTTPS Auth origin's `POST /oauth/token` using Basic, `grant_type=client_credentials`, resource `agent-core-owner-inquiry-v1` and only scope `inquiry.read`. Disable redirects, proxies, retries and token caching. Require a Bearer access token, the exact returned scope and a positive expiry of at most 600 seconds. Verify RS256 using approved issuer JWKS, exact `iss`, `sub` and `client_id`, `principal_type=service`, `type=access`, `token_use=access`, single matching audience and scope, valid time bounds and lifetime at most 600 seconds. Reject Agent, Human, delegated and mixed credentials. Discard the token after this check. No body field or handle confers identity. Authentication alone never consumes or grants an inquiry.

### CTR-OI-002 — Closed wire contract

Core MUST accept only JSON object POST requests under `/v1/owner-inquiry/`. Reject query parameters, unknown or duplicate fields, unpaired surrogates, invalid UTF-8, NUL and malformed values. The immutable binding is `agent_id`, `request_id`, `task_scope_sha256`, `message_sha256`, `expires_at`. The server supplies the deadline. Require the exact enabled registered ID and a new `owner-query-` followed by 32 lowercase hex digits. Digests are lowercase SHA-256 hex.

The trusted Personal side MUST bind the reviewed card by hashing UTF-8 JSON with sorted keys, compact separators, unescaped Unicode and no normalization, using exactly `{task_id,task_revision,owner_version,primary_ref,source_revision,supervision_revision,agent_id}`. Revisions and versions retain their application types. Core receives only that digest and the separate target ID. Hash the exact approved UTF-8 message bytes, including instructions and source-labelled material, before any wrapping. Core MUST compare both digests to the preauthorized values and recompute the message digest at send. Neither the card object nor paths to fetch belong in the request.

| Operation | Exact request | Successful response additions |
|---|---|---|
| `resolve` | `{target:{agent_id},request_id,task_scope_sha256,message_sha256}` | Opaque `target_handle` bound to principal, client, revision, target, policy and binding. `allowed_operations` equals `["send","result"]` |
| `send` | `{target_handle,request_id,message}` with 1–65536 UTF-8 bytes | Original request receipt under CTR-OI-005 |
| `result` | `{request_id,reply_cursor?}` | Original request receipt or its next verified reply page |

Every success, including each page, MUST return `status="OK"`, `contract_version="owner-inquiry-v1"`, all five binding fields at top level, `mode="materials_only"` and `tool_policy_sha256` from CTR-OI-004. Resolve checks eligibility without starting work or consuming permission. It cannot promise later admission. Reject changed or mismatched state. No endpoint accepts a caller-selected session, path, model, tool, callback, authority or alternate target.

### CTR-OI-003 — One durable consumption

Core MUST serialize admission with the original Router and current authorization. Immediately before consumption revalidate identity, handle, operations, target, policy, revision, deadlines and idle eligibility. Atomically persist both consumption of the approved grant and a unique request reservation with complete immutable binding, principal, client, authorization revision, policy digest and irreversible attempt marker before any target-side work. Enforce uniqueness for grant and request across processes, crashes, config reload and rollback. A changed grant revision cannot rearm a consumed authorization or reuse a request. Missing, stale or rolled-back consumption evidence MUST disable sends until reconciled from the authoritative record. A new inquiry needs a distinct approved grant and request.

Only the winning invocation MAY initiate one turn. Reject conflicts and duplicate sends. Recheck authorization before crossing the native admission boundary. If it changed after consumption, stop and retain the original reservation. No replay, replacement, fallback or recovery dispatch, including after a crash before delivery. A possibly consumed request permits only original-result reconciliation. An explicit pre-admission rejection requires positive proof of no delivery. Missing storage, transport failure, timeout, interrupted execution and missing evidence never authorize a second attempt. Keep unresolved work fenced.

### CTR-OI-004 — Exclusive execution with no tools

Before consuming the grant, the Router MUST establish that the target is idle, has no admitted, queued, recovering or unresolved work, and can enter and leave an exclusive window without losing, misrouting or weakening other work. Use the existing per-Agent lifecycle and queue. Never displace active work or run parallel generations. Other requests retain their original routing, order, permissions and deadlines. If these conditions or safe restoration cannot be demonstrated, reject before admission.

For this window only, trusted composition MUST select a dedicated immutable process generation under the same registered Agent and canonical workspace mapping. Use the existing native policy with `{version:1,agentId:agent_id,mode:"native-allowlist",allowedCalls:[]}`. Its RFC 8785 canonical UTF-8 digest is `tool_policy_sha256`. Require exact trusted policy identity and DSH acknowledgement before inference. Deny every native, scoped, nested, Broker, code, network, shell and subagent tool before dispatch. Absence or mismatch MUST fail closed. Never modify the ordinary process's policy in place.

The one fresh non-main delegation trajectory MUST receive only the approved message and fixed, reviewed runtime framing. Exclude main, memory, prior turns, workspace instructions, retrieval, automatic writes, hooks, plugin side effects and tool definitions. Require proof of the effective input and permitted transport before inference. An empty tool list alone is insufficient. No transcript merge, binding switch, device operation or project access. Keep the target's existing security domain. No OS isolation claim is implied.

On every exit, including restart, preserve the original attempt and quarantine unresolved effects. The Router MUST verify termination or isolation of inquiry work, then restore and verify the original configuration and ordinary routing before admitting other work. Never expose an unrestricted process to the inquiry or the inquiry policy to unrelated work. Restoration uncertainty blocks the affected route and raises an operator-visible fault.

### CTR-OI-005 — Native receipt and original reply

Core MUST bind each receipt to the authenticated principal, client, original request, registered target and exact isolated session generation. Require a durable request-to-native association, one native user message, its unique turn start and the matching terminal event. Reject competing insertions, missing coordinates or inconsistent generations. Never infer success from timestamps, role text, process exit or the latest message.

Return the native conversation field conventions for `request_status` (reserved, accepted, not_executed, failed, unknown), `execution_status` (not_started, running, completed, failed, interrupted, unknown), `reply_status` (pending, available, incomplete, unavailable, failed, unknown), `session_handle`, `session_generation`, `message_id`, `native_turn_id`, `reply_message_id`, `reply_message_id_namespace`, `reply_to`, `relation_source` and `execution_diagnostic`. Missing coordinates are null. A native turn ID is a nonnegative safe integer. Label any request-bound projection ID separately from a native reply ID. An interrupted or indeterminate execution MUST remain unknown for admission purposes.

Only `accepted/completed/available` with exact coordinates, `relation_source="native_turn"` and `reply_to=message_id` MAY carry the complete redacted final answer. Persist it before acknowledging the source. Pages MUST include `reply_body`, whole-body `reply_body_sha256`, `reply_body_bytes`, contiguous byte `reply_body_offset`, boolean `reply_body_complete` and `next_reply_cursor` (null at end). Limit total UTF-8 to 65536 bytes and each page to 6144 bytes without splitting characters. Reject oversized answers without partial success. Bind cursors to subject, client, request, generation, answer digest and offset. Never expose hidden reasoning, raw trajectories or other requests. An answer is an Agent report. Business completion remains unknown.

### CTR-OI-006 — Failure, revocation and retention

Core MUST return no answer on failure. Return a sanitized error class, contract version, `retryable=false` and a diagnostic ID. If the original request has an ambiguous outcome, include `status="UNKNOWN"`, `request_id` and `retry_preconditions=["query_original_request_only"]` only for its authorized caller. Use HTTP 400 for invalid input, 401 for invalid authentication, 403 for denied grants, 404 for absent or invisible results, 409 for conflicts or busy targets, 410 for expired authorized results and 503 for unavailable or indeterminate dependencies. An ambiguous send outcome permits only lookup under its original request ID. Never leak a foreign binding.

Admission expiry or send revocation MUST stop new sends immediately. Disable new admission in Core before retiring the dedicated Auth client. At full revocation disable result access in Core before disabling the client, regardless of residual token lifetime. Only a separately still-authorized original result may be read until `result_until`. Full revocation blocks all reads and writes on the surface, including requests holding stale tokens or handles. Retire payloads and reply pages at retention expiry. Preserve minimal durable consumption tombstones and unresolved fences independently of answer retention. Audit only pseudonymous correlation, outcome, policy digest, timing and restoration evidence. Keep credentials, message text, source labels, paths, private identifiers and token material out of diagnostics, logs and shared artifacts.

## 10. Acceptance

Each row requires executed evidence tied to the exact Core and DSH builds, Auth contract revision, environment and synthetic fixture. Record counters independently of the model. All checks below are planned and unexecuted.

| Acceptance | Contracts | Method and environment | Required evidence and expected result | Failure condition |
|---|---|---|---|---|
| ACC-OI-001 | CTR-OI-001 | Isolated Auth double and local service. Vary identity, mixed scopes, lifetime, issuer, key and configuration | Verification traces show one fresh check per valid call and zero admissions on denials | A different service, cached token or disabled configuration enters |
| ACC-OI-002 | CTR-OI-002 | Paired synthetic Personal client. Multibyte data, duplicate keys, altered owner, revision, packet, handle and deadline | Matching digest vectors and exact envelopes. Resolve starts zero turns | A single changed byte, caller deadline or foreign handle passes |
| ACC-OI-003 | CTR-OI-003 | Isolated persistent Router. Race concurrent sends, restart after each commit boundary, lose ACK and change grant revision | One reservation and at most one native admission across all runs. Crash before delivery stays fenced | Duplicate turn, released unknown, or send-on-recovery |
| ACC-OI-004 | CTR-OI-004 | Isolated real DSH with instrumented inference and plugins. Inject busy work, missing ACK, memory markers, nested tools and restoration failure | Exact policy ACK and input capture, zero foreign markers and tool effects. Ordinary work retains its routing and policy | Shared main, competing generation, extra context, side effect or unsafe resume |
| ACC-OI-005 | CTR-OI-005 | Synthetic native journals. Interleave turns, interrupt, alter offsets, mix pages and exceed size | Unique turn association, exact reassembled digest, no unproven answer or completion | An unbound reply, partial answer or terminal-only success appears |
| ACC-OI-006 | CTR-OI-006 | Isolated clock and store. Revoke send, then result, expire content and restore an old backup | Only permitted original read succeeds. Sensitive bytes absent from logs. Tombstone or safe refusal survives rollback | Replay, leaked content or continued access after revocation |

## 11. Alternatives and disposition

**ALT-OI-001**. Rejected for this proposal. A prompt on main, a fresh session without enforcement or another connector's credential would leave input, tool or caller boundaries unproved. Reconsider only with independent equivalent authority and executed isolation evidence.

## 12. Migration, compatibility, and rollback

No legacy import. Leave all existing routes unchanged. Disable new admissions first. Preserve authorized original-result settlement, tombstones and unresolved fences across rollback. If an older build cannot preserve those constraints, leave the new route disabled. A controlled installation requires an approved runbook, verified dependencies and proof of restoration before a separately authorized live inquiry.

## 13. Open questions

No normative placeholders or partial supersession. Independent review and owner acceptance remain pending. The external counterpart, implemented controls, deployment, identity grant and live results are unverified. No permission to proceed follows from this draft.
