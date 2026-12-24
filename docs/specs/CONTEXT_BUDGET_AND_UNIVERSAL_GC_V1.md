# CONTEXT_BUDGET_AND_UNIVERSAL_GC_V1

> **Formal Proof Anchor**: `formal/ContextBudgetAndGarbageCollection.lean` (15/15 theorems verified under Lean 4.37.1 `-DwarningAsError=true`, 0 error / 0 warning / 0 `sorryAx`, zero Mathlib, dual-compatible with Lean 4.19.0).
> **Executable Gate & GC Tool**: `scripts/context-budget-and-gc-gate.py`
> **Unit Tests**: `tests/test_context_budget_and_gc_gate.py`

## 1. Scope & Ownership

This specification belongs to `dsh-agent-core` (not `agent-development-governance` or `svc-workflow`) because it governs Agent Core's runtime startup injection, session lifecycle storage, and broker tool mounting.

## 2. Four Runtime Invariants

1. **Dual-Bound Static Boot Gate (`audit-boot`)**
   - Total lines across startup markdown (`AGENTS.md`, `SOUL.md`, `TOOLS.md`, `IDENTITY.md`, `USER.md`) must satisfy `totalLines <= 150`.
   - Total estimated tokens must satisfy `totalTokens <= 1200` (prevents line-count gaming where a 150-line file packs >6K tokens).
   - Every referenced `docs/*.md` or `references/*.md` path must exist on disk (`deadReferenceLinkCount == 0`).
2. **Epoch-Bounded Session Handoff (`estimate-epoch`)**
   - Unbounded $N$-turn sessions burn quadratic cumulative input tokens $N B_0 + \frac{N(N-1)}{2}\Delta$.
   - Resetting every $M$ turns ($\le 60$ min or $\le 1\text{MB}$) with compact summary $S < M\Delta$ reduces cost to linear $\Theta(N \cdot M\Delta)$ and is formally proved strictly cheaper for all $K \ge 2$ epochs.
3. **Universal Lease-Guarded Session GC (`gc-sessions`)**
   - Replaces category-whitelist GC (which skipped 345 stale 27-day `cron-run` sessions) with a universal sweep over all session namespaces (`interactive`, `cronRun`, `subAgent`, `workflowStep`, `orphan`).
   - Safety: sessions holding an active `.lock` / `.lease` or within the 5-minute write grace window are never archived (`gc_never_evicts_live_lease`).
   - Completeness: any non-live session with `ageHours >= 24` or `sizeKB >= 1024` is archived in one sweep (`gc_sweep_leaves_zero_stale_or_bloated_nonlive`, `stale_cron_run_always_archived`).
4. **Runtime Broker Tool-Discovery Cap (`clamp_runtime_tools`)**
   - Effective tools mounted into any model turn are hard-capped at `min(15, static + brokerDiscovered)` (`runtime_mounted_tools_always_bounded`).
