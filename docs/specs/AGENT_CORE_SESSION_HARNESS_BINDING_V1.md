---
spec_id: AGENT_CORE_SESSION_HARNESS_BINDING_V1
status: superseded
accepted_by: mayf3 (recorded by the owner-delegated Codex maintainer for PR #786)
accepted_at: "2026-12-30T00:58:31Z"
accepted_reviewed_head: 2564f4857a3db1bf300f4266e604b1cfd6490fd1
accepted_reviewed_sha256: 2c84ccf1c6356a19549276b7c8431376dd7c66fd79c8ac17860fdfa91d0f6170
acceptance_review_verdict: PASS
acceptance_authority_basis: >-
  After independent review the owner explicitly accepted CTR-SHB-01 and
  CTR-SHB-02 and delegated recording and merge after the final checks.
  This acceptance covers the source contract only. The installation
  selection and any deployment still require separate approval.
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
scope: [production-runtime]
governed_by: [AGENT_CORE_MAIN_SESSION_ROLLOVER_V1, AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V3, AGENT_CORE_GPT6_LUNA_REASONING_ROUTE_V1]
external_authorities: []
supersedes: []
superseded_by: AGENT_CORE_SESSION_HARNESS_BINDING_V2
owners: [mayf3]
---

# Paired session runtime

Bounded NEW / BRIEF / DURABLE at 35a480469. A separate installation binding
is required because the original rc.8 routes pin a runtime without the
writer fence. Those route definitions and the unselected installation stay
unchanged. The following addition grants no credentials, tools or operations.

**CTR-SHB-01** Only an explicit startup selection by the installer via
`AGENT_CORE_SESSION_HARNESS_SHA` selects the paired generation. Its sole
value is `20906f5fd51aded0226178dc6f1e3089ae78ad87`, the writer and reload
fixes on `514ab7b0029141b88c807704764d0d3e1eea1da4`. This selection binds
both rc.8 subscription variants and the default to that one exact revision
for the process lifetime. Preserve the distinct plugin identities, model
selection, authorization, credential paths and all existing provision checks.

**CTR-SHB-02** Reject any other selection. In the paired generation verify
the actual Harness version and commit at composition and reload. Never learn
the expected pin from the observed runtime. Fail closed on a mismatch.

**ACC-SHB-01/02** Check absent, exact and invalid selection, both subscription
paths and default, mismatched version/commit, and selection immutability.
Rollback restores the original runtime and launch configuration together.
No live change or migration is authorized by this source contract.
