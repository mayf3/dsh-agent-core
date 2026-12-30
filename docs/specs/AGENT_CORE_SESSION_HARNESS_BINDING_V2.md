---
spec_id: AGENT_CORE_SESSION_HARNESS_BINDING_V2
status: accepted
accepted_by: "Codex Root under owner delegation for the exact rc.8 pair selection"
accepted_at: "2026-12-30T04:38:45Z"
accepted_reviewed_head: ad192201f273dd32e5828bd4f2e6fa342cc30ebc
accepted_reviewed_sha256: 145677b257df179cc6e69ad87a8af0b687772119d57a250c711055237fbeba23
acceptance_review_verdict: PASS
acceptance_authority_basis: >-
  The owner delegated selection between the original and corrected rc.8
  revisions. The maintainer chose the corrected revision after independent
  product review. Effective only after final review and merge to main.
  This record authorizes no live installation.
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
authority_action: SUPERSEDE
repo: mayf3/dsh-agent-core
candidate_base: 8b9c3beb88bf1343b503c47ea70a0730d17b53e2
scope: [production-runtime]
governed_by: [AGENT_CORE_MAIN_SESSION_ROLLOVER_V1, AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V3, AGENT_CORE_GPT6_LUNA_REASONING_ROUTE_V1]
external_authorities: []
supersedes: [AGENT_CORE_SESSION_HARNESS_BINDING_V1]
superseded_by: null
owners: [mayf3]
---

# Paired session runtime for rc.8

Replace only the selected revision of the paired installation. The original
subscription routes stay on their existing baseline when the selection is
absent. This replaces V1 as a whole and grants no live operation.

**CTR-SHB2-01** Only an explicit installer selection at process startup via
`AGENT_CORE_SESSION_HARNESS_SHA` selects the paired generation. Its sole
value is `69f2b1903418ddd4466b076a28d3f70a1070bd7e`, the writer and reload
fixes on `514ab7b0029141b88c807704764d0d3e1eea1da4` including the corrected
rollback descriptor and directory error handling. Bind the default and
both rc.8 subscription variants to that one revision for the process
lifetime. Preserve distinct plugin identities, model selection, authorization,
credential paths and all existing provision checks. Later environment changes
cannot alter the selection.

**CTR-SHB2-02** Reject every other selection, including the superseded pin.
In the paired generation verify the actual Harness version and commit during
composition and reload. Never learn the expected pin from the observed runtime.
Fail closed on mismatch.

**ACC-SHB2-01/02** Exercise both contracts in isolated process tests of the
production adapter. Record the candidate and test result for the default and
both explicit variants. Require original routes when absent and only the exact
rc.8 pair when selected, including after an environment change. Fail on any
accepted old or unknown selection, wrong runtime version or mismatched commit.
A rollback restores the prior runtime and its matching launch configuration
together. No service switch, credential change or migration is authorized.
