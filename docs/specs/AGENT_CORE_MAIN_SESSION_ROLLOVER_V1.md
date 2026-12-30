---
spec_id: AGENT_CORE_MAIN_SESSION_ROLLOVER_V1
status: accepted
accepted_by: mayf3 (recorded by the owner-delegated Codex maintainer for PR #785)
accepted_at: "2026-12-30T00:15:10Z"
accepted_reviewed_head: db5aeb573d367fd2803dd5c917cbc9ced807192f
accepted_reviewed_sha256: b9811e2be80bbc79af46cc94bfb3c2f6798eec90521a2a5390c8262f85731445
acceptance_review_verdict: PASS
acceptance_authority_basis: >-
  After independent review the owner explicitly accepted CTR-MSR-01 through
  CTR-MSR-03 and delegated recording and merge after the final checks.
  This acceptance covers the source contract only. Deployment, changes to
  external schedules and any operation on existing sessions remain separate.
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
scope: [agent-definition, agent-router]
governed_by: [AGENT_WORKSPACE_SESSION_MODEL_V3, AGENT_PROCESS_LIFECYCLE_HARDENING_V4]
external_authorities: []
supersedes: []
superseded_by: null
owners: [mayf3]
---

# Lazy main session rollover

Bounded source proposal against `aa0301bc3` (NEW, BRIEF, DURABLE). At that
base the reset hook checks a nonexistent slot property and the definition
parser rejects a size limit. D-008 §9 preserves logical main and all
non-main sessions. V4 C-006–009 and C-020–022 govern the existing process.

* **CTR-MSR-01** At the existing main ingress and delivery hooks, only daily
  policies participate. The header predates the
  daily boundary or the log reaches `maxBytes` (positive safe integer,
  default 3 MiB). Missing policy and never remain disabled.
* **CTR-MSR-02** Concurrent entries share one check per agent. Defer on
  startup, busy work, or a recovery fence lacking exit evidence. Reap only
  the exact idle READY process, await its
  controlled shutdown and REAP completion within the registry wait bound.
  On failure or timeout do not archive or clear ownership. Confirm EMPTY
  immediately before moving only main. Neither ordinary nor route-aware
  startup may expire a reset's REAP fence. The next generation starts at seq 0.
* **CTR-MSR-03** Classify corrupt session log, seq gap and
  SESSION_LOG_FENCED_MISMATCH as session_log_corrupt in the session layer.
  Keep redaction, admission, retry and route decisions unchanged.

Acceptance covers real registry transitions, five simultaneous callers, busy
deferral, daily and size boundaries, and sanitized classification. Independent
review and acceptance precede merge. Deployment, external timers, historical
log repair and workflow redelivery are outside this change.
