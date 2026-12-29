---
spec_id: AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V3
status: accepted
accepted_date: 2026-10-15
accepted_by: mayf3
accepted_at: 2026-10-15T12:03:07.950464Z
accepted_reviewed_spec_commit: 44da63d21987bf7115435f0767e7851b9022836a
acceptance_review_verdict: NO_SEMANTIC_BLOCKER_FOUND_IN_EXISTING_V3_PROPOSAL
acceptance_review_receipt_sha256: 9c1450a75e024a85a5be0670cf2d31a7e17c1f166c7a7d7f18fd2a27cd00fdee
acceptance_authority_basis: >-
  Owner mayf3 explicitly approved in the current Codex task on 2026-10-15:
  "批准。接受 MCP #5，将 DSH 文档治理激活与 #497 的 CI 改造分开，
  完成最终校验后合入两仓 main。生产加载和新增权限仍另批，
  EP49 和旧 UNKNOWN 不重发。" This is current docs-only acceptance of
  the independently reviewed V3 proposal at 44da63d2 and its four-file
  activation plan. It does not reuse or overwrite PR #497's historical
  five-check approval. The independent reviewer /root/governance_adoption_review
  authored no candidate changes. Exact final-head delta review and main
  readback are retained in the activation PR; activation occurs only at merge.
spec_kind: invariant
authority_level: governing_spec
implementation_authority: none
scope:
  - mayf3/dsh-agent-core bounded governance adoption
  - local ordinary-development routing
  - exact vendor integrity and activation lifecycle
governed_by: []
external_authorities:
  - repository: mayf3/agent-development-governance
    authority_id: AGENT_DEVELOPMENT_GOVERNANCE_V1
    revision: 6301662e18adaed88e4412394ad9bdb959d92355
    relation: constrained_by
supersedes:
  - AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V2
superseded_by: null
owners: [mayf3]
---

# Bounded governance adoption V3 — accepted pilot

> Current lifecycle: accepted by mayf3 on 2026-10-15 for docs-only activation,
> independently of the CI work in PR #497. Source pin, all six Contracts, local
> rules and historical preparation observations are preserved. Main merge is
> the activation boundary; this record grants no product or production operation.
> Candidate/proposed wording in the dated preparation sections below is history.

## 1. Goal

Adopt the existing upstream PR #21 fixes and make ordinary in-contract work use
its shortest permitted route. This is one consumer adoption, not a new platform.
Preparation, acceptance, source publication and production recovery are separate.

## 2. Scope and non-goals

Scope: exact vendored files and lock, this adoption, local entrypoint/route
amendments, and the existing Spec index. No product, HR, DS/shim, credentials,
production operations, runtime budget controller, or bulk historical rewrite.
The proposed source is `2.0.0-rc.1`, not a stable release or universal rollout.

## 3. Authority and dependencies

This is the prospective top-level local adoption successor; it preserves Product
Direction/Architecture precedence and all unrelated accepted product Contracts.
Owner instructed implementation of the preceding bounded plan on 2026-09-29:
"那你帮忙直接github上操作吧". That instruction permits preparation, not invented
independent review, retrospective acceptance, or production privileges.
Source PR #21 must receive its required review and canonical integration before
this candidate activates. A source or local semantic change reopens only affected review.

## 4. Current State

`STATE-AD3-001`: at consumer `64b752d42bd466594a116f37c17cd4bef4869d51`, observed
2026-09-29T03:16:20.214729Z, the accepted lock selects source `0595e7e8a5f5bcd45660ca19fdabe932637af2ec`,
version `1.1.0`. Existing V2 retains its historical v1.0.3 pin; this
proposal records that difference without claiming to ratify earlier transitions.
Basis: `OBS-AD3-001`. New V3 and new lock are proposed; V2 remains accepted until activation.

## 5. Observations

`OBS-AD3-001`: read the lock, V2, AGENTS and local README at the consumer base above;
method: exact Git checkout, no production read. Lock is v1.1.0; AGENTS requires
an accepted implementation Spec in base for every non-mechanical change; local
rules also impose a three-round cutoff. Provenance: the cited base files.

`OBS-AD3-002`: upstream `6301662e18adaed88e4412394ad9bdb959d92355`, isolated clean checkout, observed 2026-09-29;
method: full unittest/manifest checks; result: 133 tests and manifest check pass.
Initial review regressions produced 5 failures; the separate current/legacy
regressions produced 3 failures before the final repair. All now pass. Provenance: upstream
PR #21 and `tests/test_pr21_review_regressions.py`. These are mechanism results,
not proof that Agent delivery latency or HR recovery has improved.

## 6. Claims and assumptions

`CLM-AD3-001` (SUPPORTED by EVD-AD3-001): the candidate fixes the declared route
contradictions. No claim of production readiness, automatic acceptance, or 99%
availability follows. Actual delivery-time improvement remains unmeasured.

## 7. Evidence relations

`EVD-AD3-001`: OBS-AD3-001/002 SUPPORTS CLM-AD3-001 at the two exact Git revisions
and observation times above; sufficient for selecting a candidate pilot, not
local acceptance or runtime safety. Evidence sources: consumer base files and
upstream PR #21; limits include declared-record semantics and isolated tests.

## 8. Decisions

`DEC-AD3-001`: pin one exact candidate and change local routing only as enumerated
below. Reject floating main and silently overriding accepted product meaning.
Owner: mayf3, proposed for acceptance; independent review must validate the delta.

`DEC-AD3-002`: preserve history and all real safety/authorization boundaries while
allowing proportional work. Reject blanket three-round cutoff, forced full review
for every commit, and widening an operation-only blocker to unrelated development.
Owner: mayf3, proposed for acceptance; no execution power originates from this proposal.

## 9. Contracts

**CTR-AD3-001 — Exact source.** Based on DEC-AD3-001, the lock MUST select source
`6301662e18adaed88e4412394ad9bdb959d92355`, version `2.0.0-rc.1`, distribution `development-governance-v0`,
manifest SHA-256 `645a8c2d14cb03838dc7ecb6e3ac2f5f809bd536cf764384d0da974732e3cf23`. All managed files MUST match that manifest.
A mutable branch/tag or local edit cannot substitute; later updates are explicit.

**CTR-AD3-002 — Honest activation.** Preparation MUST keep V3/lock proposed,
accepted fields absent/null, V2 unchanged and accepted. Before activation obtain
source integration, independent local review and attributable maintainer acceptance
of exact reviewed coordinates. Atomically accept V3/lock, supersede V2 with mutual
backlink, update the index, preserve preparation fields and historical meanings.
Final-Head delta recheck and merge into main make the adoption active, not the PR title.

**CTR-AD3-003 — Local routing.** Based on DEC-AD3-002, REUSE inside existing accepted
implementation Contracts MUST NOT require a new Spec solely for internal changes.
V3 permits a single atomic Spec-delta/code PR for bounded AMEND/NEW + ROUTINE/DURABLE
with owner task authorization and independent acceptance of the delta before merge.
It MUST NOT contradict higher authority, replace accepted meaning, widen privileges,
change Secret/Grant boundaries, introduce destructive data changes or grant production
access. CONTROLLED and SUPERSEDE remain docs-first; unaccepted proposals authorize no code.

**CTR-AD3-004 — Bounded review and stops.** Current decisions MUST identify actual
affected boundaries and review impact using the imported protocol. No raw SHA change
alone requires full review. Current records require route schema v2 and explicit blocker scope. Legacy v1
omitted scope is inspection-only, never current-readiness credit. The earlier local mandatory three-round guard
is replaced by non-normative reassessment guidance; no global numeric cutoff or new
Agent formation is imposed. Actual permission/evidence failures still stop dependent work.

**CTR-AD3-005 — Preservation.** Except the enumerated adoption/local-policy delta,
product Contracts, architecture, code, protected state, historical receipts and actors
MUST stay unchanged. A changed source pin does not authorize HR recovery, clear fences,
replay operations, deploy code, or install controller changes. No normative history rewrite.

**CTR-AD3-006 — Verification and rollback.** Integrity MUST be checked with the
actual vendored verifier, route cases against the actual imported validator, and
adoption transitions against the complete raw RKGV1/V0/V1/V2/V3 metadata set.
Rollback MUST restore lock, vendor bytes, local entrypoints and adoption lifecycle
together via a reviewed repository change; it does not roll back runtime/data or
silently erase adoption history. Historical references remain readable.

## 10. Acceptance

All cases require exact candidate/base, actor, time, command/result and limits in
the existing PR record. Tests are not an independent acceptance recommendation.

| Case | Contracts | Method and required evidence | Failure condition |
|---|---|---|---|
| ACC-AD3-001 | 001,005,006 | manifest parity and vendored verifier; exact source head and changed paths | any mismatch, unrelated product/credential change or floating source |
| ACC-AD3-002 | 002,005,006 | raw five-record transition before/after, independent reviewed/final-head bindings | premature retirement, missing reciprocal edge, forged acceptance or normalized-only proof |
| ACC-AD3-003 | 003,004 | imported validator: REUSE ordinary repair, DELTA with moved head, operation-only NO and implementation YES | forced new Spec/full re-review/global stop |
| ACC-AD3-004 | 003,004,005 | explicit wrong scope, invalid mandate, CONTROLLED and SUPERSEDE atomic negatives | unsafe operation permitted, fake legacy scope used as permission |
| ACC-AD3-005 | 003,004,006 | local entrypoint review and raw contract coverage; opt-in later real task sample | atomic path enabled before acceptance, mandatory numeric cutoff retained, runtime success invented |

Coverage: 001→001; 002→002; 003→003/004/005; 004→003/004/005; 005→001/002/004;
006→001/002/005. Mechanism tests cannot prove real delivery-time improvement.

## 11. Alternatives and disposition

Keep v1.1.0: valid until activation, but retains diagnosed route issues.
Edit imported files by hand: rejected because lock parity would be lost.
Rebuild the whole governance/runtime platform: excluded; use the existing PR,
vendor, validator and local-policy surfaces. Broader versioning changes are deferred.

## 12. Migration, compatibility, and rollback

Forward-only pilot. Existing tasks/evidence do not lose validity merely because
this adoption exists; changed inputs and live operations keep their actual gates.
Before activation, this branch does not change main's rules. After activation,
record separately source-ready, locally adopted and observed task results. No
claim of runtime duplicate suppression or bounded recovery without that implementation.
Rollback follows CTR-AD3-006 and the preserved lineage; do not edit old receipts.

## 13. Open questions

Source PR #21 integration is satisfied: the exact source `6301662e18adaed88e4412394ad9bdb959d92355`
was merged into upstream main by `d38c94dc6df8e8d8e0bfe45528dadfe5c9bf2543`
on 2026-09-29T03:26:17Z. Source: https://github.com/mayf3/agent-development-governance/pull/21.
Owner acceptance and independent proposal/activation-plan review are complete.
The activation PR records the final-head delta review and main merge/readback;
no pre-merge record by itself establishes active adoption.
No unresolved question grants implementation or production authority. Future
executor-level duplicate suppression and measured delivery improvements are not
prerequisites of current HR recovery or this bounded governance repair.
<!-- BEGIN PHASE2_READOPTION -->

## 14. Explicit rc.3 distribution update acceptance — 2026-11-07

This is the explicit later-update record permitted by CTR-AD3-001's final
sentence, under the unchanged adoption Contracts and source/local-review/main
activation procedure. The original rc.1 source pin and 2026-10-15 acceptance
above remain historical records of that adoption; they are not rewritten or
represented as acceptance of rc.3. No new routing or product Contract is added.

Owner mayf3's current acceptance is bound to reviewed semantic head
`7f36750bf08d308cd7f648153e24c0b0e528e4c6`, including exact preparation commit
`b8333ef43d3e3433d5276cb8af49be7c949a18c8`.
Authority: https://github.com/mayf3/dsh-agent-core/pull/642#issuecomment-6701500077
Registry ruling: `rulings[id=owner-20261107-642-643-1377]`.
The original ruling is dated 2026-11-07. The comment timestamp
`2026-11-07T03:13:36Z` is the regulatory transcription time; this accepted lock
record was applied at `2026-11-07T03:20:10.813730Z`. The external registry ID is supplied by
the mandate/transcription, not an independently inspected local registry.

| Coordinate | Exact value |
|---|---|
| Source repository | `mayf3/agent-development-governance` |
| Source commit | `c1fad8976e50e96adb27a4c7e2dd4f97bf2e899e` |
| Distribution/version | `development-governance-v0` / `2.0.0-rc.3` |
| Manifest SHA-256 | `3ce456bec3af4ee6c9f725cf8d587ed1a3e70812574633fda9bddc06016a0841` |
| Prepared lock SHA-256 at b8333ef4 | `2c79ab4da7245dc1875e98300af6d2fefd75245d1be06ad3d3e9d9f86b30ad6c` |
| Accepted lock SHA-256 | `0cb6acb6e7839ee2b6d0312653e6c5efc680512a36bf44a842db3aa79dc5a8b5` |
| Lock lifecycle | `accepted`; actor `mayf3`; acceptance recording time above |
| Preparation metadata and managed files | preserved exactly from b8333ef4 |

Acceptance changes only lock `adoption.status`, `accepted_by`, `accepted_at`.
The 25 managed-file hashes/sizes, source pin and manifest digest are unchanged.
Raw verifier/manifest parity, complete five-record governing adoption lifecycle,
exact structural native lifecycle and source-preservation evidence are archived
in `docs/reports/642-phase2-20261107/` and `RECEIPT-642-PHASE2.md`.
Final-HEAD independent review is `PENDING_REGULATOR`; authority activation still
requires that review and main merge. Neither a proposed lock nor this unmerged
accepted update is represented as currently activated main authority. Product
implementation, deployment, production access and runtime acceptance remain none.
<!-- END PHASE2_READOPTION -->

## 15. Accepted explicit update for one historical predecessor

This distribution update takes effect only on main. It follows CTR-AD3-001
through CTR-AD3-006 and preserves the original decisions, contracts, local
routes and prior acceptances. The [upstream rule](https://github.com/mayf3/agent-development-governance/blob/43b1c6f4608a632aafa7cd8e674d7331f111237f/docs/specs/AGENT_HISTORICAL_PREDECESSOR_V1.md)
defines the check. The accepted [lock](../../.agents/governance.lock.json)
and [local registration](../../.agents/local/core-predecessor.json) bind
the same distribution. The local acceptance below covers both files.

| Reviewed distribution | Coordinate |
|---|---|
| Source | `mayf3/agent-development-governance` at `c687a0d759e7750d0272d07fd64a0f7a9876086c` |
| Version | `development-governance-v0` / `2.0.0-rc.13` |
| Manifest SHA-256 | `65a0e1055846dee3a6f0d28019a4891b1697369a420562b0462e7694d5b83f9c` |
| Prepared lock SHA-256 | `577fdb21769228ecd86655e18b6eea60f1c4689cdb2f5f9a55a4373c34ea4075` |
| Prepared registration SHA-256 | `8f27ce694e8dde33326e02a249b248207ff0de4754013d11717693a45aee5ec3` |

The last accepted lock at Core `d2781a843a5511e6839ff89616330a954bfedf6c`
covered 25 files. At Core `88263858e461a236b278437c9b89fb4b995da296` the
rc.12 lock is proposed. Both sets match their source manifests. Of 33 files,
17 are identical, 8 changed and 8 were added. Review includes the changed
development guidance and templates and the additional repository quality,
model comparison and evidence checks. The route schema and route validator
are byte-identical. Earlier acceptance does not carry over to this update.
The reviewed rc.13 distribution has 34 files. Relative to rc.12 only the
grammar version and [format guidance](../../.agents/protocol/SPEC_FORMAT_V0.md#28-one-historical-predecessor)
change, with one additional [checker](../../.agents/tools/check_core_predecessor.py).
The ordinary transition validator and schema remain unchanged.

The local recognition is limited to the original acceptance of
`AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V1` in
[`575782d712df9171a1d3e13398b846204a92b07a`](https://github.com/mayf3/dsh-agent-core/blob/575782d712df9171a1d3e13398b846204a92b07a/docs/specs/AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V1.md).
Its acceptance record and §1 identify an accepted, contract-bearing Spec.
Only for its whole replacement by `AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V2`
does it qualify as a `governing_spec` under CTR-HP-001 and CTR-HP-002.
Missing historical fields remain unknown. No other edge gains an exception.
V1 remains active. V2 acceptance and V1 retirement require an independent
whole-Spec transition. This record grants no implementation, tool access,
deployment or runtime authority.

Owner-delegated Codex maintainer for mayf3 (PR #780) accepted the independently reviewed preparation
`ab63078380d9f6606d691f1956802251afb27f3b` at `2026-12-29T13:07:08Z`
under explicit repository Owner delegation limited to this transition.
The final acceptance delta requires independent verification before merge.

| Accepted artifact | SHA-256 |
|---|---|
| Lock | `88021875a7014cd48975d7ce5dd594161116bba31fc4dfa2a7cf971ea4724d0e` |
| Registration | `722348243942d3a6d08d47e3f70c995fe02c8c88682465fbae32dbbee6f86a6f` |
