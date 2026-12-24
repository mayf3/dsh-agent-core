namespace ContextBudgetAndGarbageCollection

set_option maxHeartbeats 1000000

/-!
Formal Mathematical Model & Machine-Verified Proofs (v1.0):
Long-Term Context Budget, Quadratic-to-Linear Token Burn Control,
Universal Lease-Guarded Session GC, and Dynamic Tool Cap.

Zero Mathlib, dual-compatible with Lean 4.19.0 and Lean 4.37.1 (`-DwarningAsError=true`).

Directly addresses the 4 production context-bloat root causes:
  1. Static Boot Bloat & Line-Count Gaming (e.g., 150-line file packing ~6K tokens):
     Dual hard ceiling (`bootLines ≤ 150 ∧ bootTokens ≤ 1200`) + zero dead reference links.
  2. Quadratic O(N^2) Token Burn in Unbounded Sessions:
     Exact arithmetic proof that unbounded N-turn sessions burn quadratic cumulative input tokens,
     whereas epoch-bounded handoffs (reset every M turns with bounded summary S) reduce cost to
     strictly linear O(N) with provable savings for K ≥ 2 epochs.
  3. GC Blind Spots (e.g., 345 stale 27-day `cron-run` sessions skipped by category whitelist):
     Universal Lease-Guarded GC over ALL session kinds (`interactive`, `cronRun`, `subAgent`,
     `orphan`) with safety (never evict live lease) AND completeness (zero stale/oversized
     non-live survivors after 1 sweep) + steady-state fleet storage upper bound.
  4. Runtime Broker Tool Discovery Ceiling:
     Hard cap `mountedTools ≤ 15` across static + dynamically discovered broker tools.
-/

/-! ### Part 1: Dual-Bound Static Boot Gate & Dead-Link Prevention -/

def maxBootLines : Nat := 150
def maxBootTokens : Nat := 1200
def maxMountedTools : Nat := 15
def maxTokensPerToolSchema : Nat := 200

structure StaticBootBundle where
  totalLines : Nat
  totalTokens : Nat
  deadReferenceLinkCount : Nat
  deriving DecidableEq, Repr

/-- Rejects line-count gaming (≤150 lines but >1200 tokens) and dead doc links. -/
def staticBootAllowed (b : StaticBootBundle) : Bool :=
  decide (b.totalLines ≤ maxBootLines)
    && decide (b.totalTokens ≤ maxBootTokens)
    && decide (b.deadReferenceLinkCount = 0)

theorem line_count_gaming_rejected
    (b : StaticBootBundle)
    (hOverTok : maxBootTokens < b.totalTokens) :
    staticBootAllowed b = false := by
  have hFalse : decide (b.totalTokens ≤ maxBootTokens) = false := by
    simp; omega
  simp [staticBootAllowed, hFalse]

theorem dead_reference_link_rejected
    (b : StaticBootBundle)
    (hDead : 0 < b.deadReferenceLinkCount) :
    staticBootAllowed b = false := by
  have hFalse : decide (b.deadReferenceLinkCount = 0) = false := by
    simp; omega
  simp [staticBootAllowed, hFalse]

theorem compliant_boot_bundle_admitted
    (b : StaticBootBundle)
    (hLines : b.totalLines ≤ maxBootLines)
    (hTok : b.totalTokens ≤ maxBootTokens)
    (hNoDead : b.deadReferenceLinkCount = 0) :
    staticBootAllowed b = true := by
  simp [staticBootAllowed, hLines, hTok, hNoDead]

/-! ### Part 2: Exact Arithmetic Proof of Quadratic O(N^2) vs Linear O(N) Token Burn -/

/-- Exact cumulative input tokens over `n` turns starting from base context `b0`
    when each turn appends `delta` tokens to the conversation history. -/
def cumulativeInputTokens (b0 delta : Nat) : Nat → Nat
  | 0 => 0
  | n + 1 => cumulativeInputTokens b0 delta n + (b0 + n * delta)

/-- Standard triangular number sum: `sum_{k=0}^{n-1} k`. -/
def triSum : Nat → Nat
  | 0 => 0
  | n + 1 => triSum n + n

theorem two_mul_triSum (n : Nat) : 2 * triSum n = n * (n - 1) := by
  induction n with
  | zero => rfl
  | succ k ih =>
    cases k with
    | zero => rfl
    | succ m =>
      simp only [triSum, Nat.add_sub_cancel] at ih ⊢
      have h1 : 2 * (triSum m + m + (m + 1)) = 2 * (triSum m + m) + 2 * (m + 1) := by
        omega
      rw [h1, ih]
      have h2 : (m + 1) * m + 2 * (m + 1) = (m + 1 + 1) * (m + 1) := by
        calc
          (m + 1) * m + 2 * (m + 1) = (m + 1) * m + (m + 1) * 2 := by rw [Nat.mul_comm 2 (m + 1)]
          _ = (m + 1) * (m + 2) := by rw [← Nat.mul_add]
          _ = (m + 2) * (m + 1) := by rw [Nat.mul_comm]
      exact h2

/-- Closed form: `cumulativeInputTokens b0 delta n = n * b0 + triSum n * delta`. -/
theorem cumulativeInputTokens_closed_form (b0 delta n : Nat) :
    cumulativeInputTokens b0 delta n = n * b0 + triSum n * delta := by
  induction n with
  | zero => simp [cumulativeInputTokens, triSum]
  | succ k ih =>
    simp only [cumulativeInputTokens, triSum, ih]
    rw [Nat.succ_mul, Nat.add_mul]
    omega

/-- Exact 2× closed form showing the quadratic `n * (n - 1) * delta` term explicitly. -/
theorem two_mul_cumulativeInputTokens (b0 delta n : Nat) :
    2 * cumulativeInputTokens b0 delta n = 2 * n * b0 + n * (n - 1) * delta := by
  rw [cumulativeInputTokens_closed_form]
  have hT := two_mul_triSum n
  calc
    2 * (n * b0 + triSum n * delta)
        = 2 * (n * b0) + 2 * (triSum n * delta) := by rw [Nat.mul_add]
    _   = 2 * n * b0 + (2 * triSum n) * delta := by rw [Nat.mul_assoc, Nat.mul_assoc]
    _   = 2 * n * b0 + n * (n - 1) * delta := by rw [hT]

/-- Cumulative input tokens under Epoch-Bounded Handoff:
    `k` epochs of `m` turns each; epoch 1 starts at `b0`, subsequent epochs reset history
    and carry only a bounded structured summary `summaryTok`. -/
def epochBoundedTokens (b0 summaryTok delta m : Nat) : Nat → Nat
  | 0 => 0
  | 1 => cumulativeInputTokens b0 delta m
  | k + 1 => epochBoundedTokens b0 summaryTok delta m k + cumulativeInputTokens (b0 + summaryTok) delta m

/-- Helper: splitting an unbounded session of `(a + b)` turns adds cross-term `a * b * delta`. -/
theorem triSum_add (a b : Nat) : triSum (a + b) = triSum a + triSum b + a * b := by
  induction b with
  | zero => simp [triSum]
  | succ k ih =>
    rw [Nat.add_succ, triSum, ih, triSum, Nat.mul_succ]
    omega

/-- Unbounded cost for `(k + 1) * m` turns splits into previous `k * m` turns
    plus the new `m` turns shifted by `k * m * delta` per turn! -/
theorem cumulativeInputTokens_add (b0 delta a b : Nat) :
    cumulativeInputTokens b0 delta (a + b) =
      cumulativeInputTokens b0 delta a + cumulativeInputTokens b0 delta b + a * b * delta := by
  rw [cumulativeInputTokens_closed_form, cumulativeInputTokens_closed_form,
      cumulativeInputTokens_closed_form, triSum_add]
  rw [Nat.add_mul, Nat.add_mul, Nat.add_mul]
  omega

/-- Key Theorem (Quadratic-to-Linear Cost Dominance):
    Whenever the carried summary `summaryTok < m * delta` (a compact checkpoint is smaller
    than one full epoch of raw transcript), resetting every `m` turns is STRICTLY cheaper
    than keeping an unbounded session for any `k ≥ 2` epochs (`k * m` turns)! -/
theorem epoch_handoff_strictly_cheaper_than_unbounded
    (b0 summaryTok delta m k : Nat)
    (hm : 0 < m)
    (hCompact : summaryTok < m * delta)
    (hk : 2 ≤ k) :
    epochBoundedTokens b0 summaryTok delta m k < cumulativeInputTokens b0 delta (k * m) := by
  induction k with
  | zero => omega
  | succ n ih =>
    cases n with
    | zero => omega
    | succ r =>
      cases r with
      | zero =>
        -- Base case k = 2: 2 epochs of length m
        have h2m : 2 * m = m + m := by omega
        rw [h2m, cumulativeInputTokens_add]
        simp only [epochBoundedTokens]
        rw [cumulativeInputTokens_closed_form (b0 + summaryTok) delta m,
            cumulativeInputTokens_closed_form b0 delta m]
        have h1 : m * (b0 + summaryTok) = m * b0 + m * summaryTok := Nat.mul_add m b0 summaryTok
        have h2 : m * summaryTok < m * (m * delta) := Nat.mul_lt_mul_of_pos_left hCompact hm
        have h3 : m * (m * delta) = m * m * delta := by rw [Nat.mul_assoc]
        omega
      | succ r' =>
        -- Inductive step k = (r' + 1 + 1) + 1 ≥ 3
        let p := r' + 1 + 1
        have hp : 2 ≤ p := by omega
        have ih' : epochBoundedTokens b0 summaryTok delta m p < cumulativeInputTokens b0 delta (p * m) := ih hp
        have hkm : (p + 1) * m = p * m + m := by
          rw [Nat.add_mul, Nat.one_mul]
        change epochBoundedTokens b0 summaryTok delta m (p + 1) < cumulativeInputTokens b0 delta ((p + 1) * m)
        rw [hkm, cumulativeInputTokens_add]
        have hUnfold :
            epochBoundedTokens b0 summaryTok delta m (p + 1) =
              epochBoundedTokens b0 summaryTok delta m p +
                cumulativeInputTokens (b0 + summaryTok) delta m := rfl
        rw [hUnfold,
            cumulativeInputTokens_closed_form (b0 + summaryTok) delta m,
            cumulativeInputTokens_closed_form b0 delta m]
        have h1 : m * (b0 + summaryTok) = m * b0 + m * summaryTok := Nat.mul_add m b0 summaryTok
        have hStep : m * summaryTok < p * m * m * delta := by
          have hBase : m * summaryTok < m * (m * delta) := Nat.mul_lt_mul_of_pos_left hCompact hm
          have hAssoc : m * (m * delta) = 1 * m * m * delta := by
            simp [Nat.mul_assoc]
          have hMono : 1 * m * m * delta ≤ p * m * m * delta := by
            have hGe : 1 ≤ p := by omega
            have hM1 : 1 * m ≤ p * m := Nat.mul_le_mul_right m hGe
            have hM2 : 1 * m * m ≤ p * m * m := Nat.mul_le_mul_right m hM1
            exact Nat.mul_le_mul_right delta hM2
          omega
        omega

/-! ### Part 3: Universal Lease-Guarded Session GC (Zero Cron-Run Blind Spots) -/

inductive SessionKind where
  | interactive
  | cronRun
  | subAgent
  | workflowStep
  | orphan
  deriving DecidableEq, Repr

structure SessionRecord where
  sessionId : Nat
  kind : SessionKind
  hasLiveLease : Bool
  ageHours : Nat
  sizeKB : Nat
  deriving DecidableEq, Repr

def maxIdleHours : Nat := 24
def maxSessionKB : Nat := 1024  -- 1 MB hard ceiling

/-- Universal predicate: ignores SessionKind completely so `cronRun` / `orphan` can NEVER
    escape GC! Protected ONLY by `hasLiveLease = true`. -/
def shouldArchiveSession (s : SessionRecord) : Bool :=
  (!s.hasLiveLease) && (decide (maxIdleHours ≤ s.ageHours) || decide (maxSessionKB ≤ s.sizeKB))

def isBloatedOrStale (s : SessionRecord) : Bool :=
  decide (maxIdleHours ≤ s.ageHours) || decide (maxSessionKB ≤ s.sizeKB)

/-- One GC sweep removes all sessions satisfying `shouldArchiveSession`. -/
def gcSweep (sessions : List SessionRecord) : List SessionRecord :=
  sessions.filter (fun s => !shouldArchiveSession s)

/-- Safety Theorem: No session with an active live lease is EVER archived by GC. -/
theorem gc_never_evicts_live_lease
    (sessions : List SessionRecord) (s : SessionRecord)
    (hMem : s ∈ sessions) (hLive : s.hasLiveLease = true) :
    s ∈ gcSweep sessions := by
  simp only [gcSweep, List.mem_filter]
  exact ⟨hMem, by simp [shouldArchiveSession, hLive]⟩

/-- Zero-Blind-Spot Completeness Theorem:
    After ONE GC sweep, ZERO non-live stale or bloated sessions survive —
    regardless of `kind` (`cronRun`, `orphan`, `interactive`, `subAgent`, `workflowStep`). -/
theorem gc_sweep_leaves_zero_stale_or_bloated_nonlive
    (sessions : List SessionRecord) (s : SessionRecord)
    (hSurv : s ∈ gcSweep sessions)
    (hNotLive : s.hasLiveLease = false) :
    s.ageHours < maxIdleHours ∧ s.sizeKB < maxSessionKB := by
  simp only [gcSweep, List.mem_filter] at hSurv
  have hKeep := hSurv.2
  simp [shouldArchiveSession, hNotLive] at hKeep
  exact hKeep

/-- Specific regression guarantee for the 27-day `cron-run` incident:
    any non-live `cronRun` session aged ≥ 24h or sized ≥ 1MB is guaranteed archived. -/
theorem stale_cron_run_always_archived
    (s : SessionRecord)
    (_hCron : s.kind = .cronRun)
    (hNotLive : s.hasLiveLease = false)
    (hOldOrBig : maxIdleHours ≤ s.ageHours ∨ maxSessionKB ≤ s.sizeKB) :
    shouldArchiveSession s = true := by
  rcases hOldOrBig with hOld | hBig
  · have hD : decide (maxIdleHours ≤ s.ageHours) = true := by simp [hOld]
    simp [shouldArchiveSession, hNotLive, hD]
  · have hD : decide (maxSessionKB ≤ s.sizeKB) = true := by simp [hBig]
    simp [shouldArchiveSession, hNotLive, hD]

/-- Total disk/context footprint of a list of sessions in KB. -/
def totalFootprintKB : List SessionRecord → Nat
  | [] => 0
  | s :: rest => s.sizeKB + totalFootprintKB rest

/-- Steady-State Bounded Storage Theorem:
    If every surviving session in a list is bounded by `maxSessionKB` (e.g., live sessions
    enforce the 1MB/60m handoff cap and non-live oversized sessions were swept by GC),
    total fleet footprint is strictly bounded by `sessions.length * maxSessionKB`! -/
theorem bounded_sessions_have_bounded_fleet_footprint
    (sessions : List SessionRecord)
    (hBound : ∀ s ∈ sessions, s.sizeKB ≤ maxSessionKB) :
    totalFootprintKB sessions ≤ sessions.length * maxSessionKB := by
  induction sessions with
  | nil => simp [totalFootprintKB]
  | cons hd tl ih =>
    simp only [totalFootprintKB, List.length_cons]
    have hHd : hd.sizeKB ≤ maxSessionKB := hBound hd (by simp)
    have hTl : totalFootprintKB tl ≤ tl.length * maxSessionKB :=
      ih (fun s hs => hBound s (by simp [hs]))
    rw [Nat.succ_mul]
    omega

/-! ### Part 4: Runtime Broker Tool-Discovery Ceiling -/

structure RuntimeToolSet where
  staticToolCount : Nat
  brokerDiscoveredCount : Nat
  deriving DecidableEq, Repr

/-- Hard runtime cap applied by the tool injector before every model call. -/
def effectiveMountedTools (t : RuntimeToolSet) : Nat :=
  Nat.min maxMountedTools (t.staticToolCount + t.brokerDiscoveredCount)

theorem runtime_mounted_tools_always_bounded (t : RuntimeToolSet) :
    effectiveMountedTools t ≤ maxMountedTools := by
  exact Nat.min_le_left maxMountedTools (t.staticToolCount + t.brokerDiscoveredCount)

theorem runtime_tool_schema_tokens_bounded (t : RuntimeToolSet) :
    effectiveMountedTools t * maxTokensPerToolSchema ≤ maxMountedTools * maxTokensPerToolSchema := by
  exact Nat.mul_le_mul_right maxTokensPerToolSchema (runtime_mounted_tools_always_bounded t)

/-! ### Axiom Verification (Zero `sorryAx`) -/

#print axioms line_count_gaming_rejected
#print axioms dead_reference_link_rejected
#print axioms compliant_boot_bundle_admitted
#print axioms two_mul_triSum
#print axioms cumulativeInputTokens_closed_form
#print axioms two_mul_cumulativeInputTokens
#print axioms triSum_add
#print axioms cumulativeInputTokens_add
#print axioms epoch_handoff_strictly_cheaper_than_unbounded
#print axioms gc_never_evicts_live_lease
#print axioms gc_sweep_leaves_zero_stale_or_bloated_nonlive
#print axioms stale_cron_run_always_archived
#print axioms bounded_sessions_have_bounded_fleet_footprint
#print axioms runtime_mounted_tools_always_bounded
#print axioms runtime_tool_schema_tokens_bounded

end ContextBudgetAndGarbageCollection
