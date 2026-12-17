import Std

/-!
# Owner follow-up cohort disposition, replay gate, auto-escalation and human readback model

Contract: AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1 / CTR-OF-007, CTR-OF-008.
Implementation context:
- `packages/production-runtime/src/workflow/owner-assistance-followup-disposition.js`
- `packages/production-runtime/src/workflow/owner-assistance-followup-retest.js`

This module models the pure authorization and disposition decision gates:
- Strict cohort isolation (`MANAGED`, `LEGACY`, `UNKNOWN`) with zero birth backfill.
- Bounded `MANAGED` `escalate_to_human` gate (requires `PERSONAL_DECISION`,
  valid `questionDraft`, active designated recipient, and rejects forbidden
  triggers such as timer/unclaimed/model-limit/lost-history).
- Strict `pre_resolve` gate (blocks replay on evicted/missing/effect-unknown/
  unreconciled/effect-exists across all cohorts, requires `TECHNICAL` +
  `ACCEPTED` custody for `MANAGED`, and requires verified `CTR-OF-008` retest
  across all cohorts).
- Distinct human-gate readback stages (write ACK never proves `HUMAN_REQUIRED`,
  delivery, answer, resolution or completion).
- Zero generic governance system creation across all outcomes.
-/

set_option warningAsError true

namespace OwnerFollowupDisposition

inductive Cohort where
  | managed
  | legacy
  | unknown
  deriving DecidableEq, Repr

inductive Classification where
  | personalDecision
  | technical
  | effectUnknown
  | thirdPartyWait
  | existingDecision
  | unclassified
  deriving DecidableEq, Repr

inductive DetailStatus where
  | ownerPending
  | humanRequired
  | resolved
  | other
  deriving DecidableEq, Repr

inductive CustodyState where
  | none
  | waiting
  | accepted
  deriving DecidableEq, Repr

structure ReplayFacts where
  evicted : Bool
  missing : Bool
  effectUnknown : Bool
  unreconciled : Bool
  effectExists : Bool
  deriving DecidableEq, Repr

def replayBlocked (rf : ReplayFacts) : Bool :=
  rf.evicted || rf.missing || rf.effectUnknown || rf.unreconciled || rf.effectExists

structure ActionInput where
  cohort : Cohort
  status : DetailStatus
  hasAccess : Bool
  gapPresent : Bool
  now : Nat
  deadline : Nat
  routed : Bool
  classification : Classification
  dispositionRefValid : Bool
  custody : CustodyState
  replay : ReplayFacts
  retestVerified : Bool
  forbiddenTriggerOnly : Bool
  questionValid : Bool
  recipientActive : Bool
  normalResolveLegal : Bool
  deriving DecidableEq, Repr

inductive GateCode where
  | ok
  | legacyNoManagedClassification
  | unknownNoManagedClassification
  | legacyOriginalPath
  | unknownAttributionGovernance
  | accessMissing
  | statusNotOwnerPending
  | handoffRequired
  | triggerInsufficient
  | personalDecisionRequired
  | dispositionRefInvalid
  | questionInvalid
  | recipientInactive
  | routingMissing
  | technicalRequired
  | replayForbidden
  | custodyNotAccepted
  | normalResolveNotLegal
  | retestUnverified
  deriving DecidableEq, Repr

structure GateDecision where
  ok : Bool
  code : GateCode
  createsGenericGovernance : Bool
  deriving DecidableEq, Repr

def evaluateClassify (inp : ActionInput) : GateDecision :=
  match inp.cohort with
  | .legacy => ⟨false, .legacyNoManagedClassification, false⟩
  | .unknown => ⟨false, .unknownNoManagedClassification, false⟩
  | .managed =>
      if !inp.dispositionRefValid then
        ⟨false, .dispositionRefInvalid, false⟩
      else if inp.classification = .personalDecision then
        if !inp.questionValid then ⟨false, .questionInvalid, false⟩
        else if !inp.recipientActive then ⟨false, .recipientInactive, false⟩
        else ⟨true, .ok, false⟩
      else
        ⟨true, .ok, false⟩

def evaluateCustodyAction (inp : ActionInput) : GateDecision :=
  match inp.cohort with
  | .legacy => ⟨false, .legacyNoManagedClassification, false⟩
  | .unknown => ⟨false, .unknownNoManagedClassification, false⟩
  | .managed =>
      if !inp.hasAccess then ⟨false, .accessMissing, false⟩
      else if inp.gapPresent || inp.deadline ≤ inp.now then ⟨false, .handoffRequired, false⟩
      else if !inp.routed then ⟨false, .routingMissing, false⟩
      else ⟨true, .ok, false⟩

def evaluateAutoEscalate (inp : ActionInput) : GateDecision :=
  match inp.cohort with
  | .legacy => ⟨false, .legacyOriginalPath, false⟩
  | .unknown => ⟨false, .unknownAttributionGovernance, false⟩
  | .managed =>
      if !inp.hasAccess then ⟨false, .accessMissing, false⟩
      else if inp.status ≠ .ownerPending then ⟨false, .statusNotOwnerPending, false⟩
      else if inp.gapPresent || inp.deadline ≤ inp.now then ⟨false, .handoffRequired, false⟩
      else if !inp.routed then
        if inp.forbiddenTriggerOnly then ⟨false, .triggerInsufficient, false⟩
        else ⟨false, .personalDecisionRequired, false⟩
      else if inp.classification ≠ .personalDecision then
        if inp.forbiddenTriggerOnly then ⟨false, .triggerInsufficient, false⟩
        else ⟨false, .personalDecisionRequired, false⟩
      else if inp.forbiddenTriggerOnly then ⟨false, .triggerInsufficient, false⟩
      else if !inp.dispositionRefValid then ⟨false, .dispositionRefInvalid, false⟩
      else if !inp.questionValid then ⟨false, .questionInvalid, false⟩
      else if !inp.recipientActive then ⟨false, .recipientInactive, false⟩
      else ⟨true, .ok, false⟩

def evaluatePreResolve (inp : ActionInput) : GateDecision :=
  if !inp.hasAccess then ⟨false, .accessMissing, false⟩
  else if inp.status ≠ .ownerPending then ⟨false, .statusNotOwnerPending, false⟩
  else if inp.gapPresent || inp.deadline ≤ inp.now then ⟨false, .handoffRequired, false⟩
  else
    match inp.cohort with
    | .managed =>
        if !inp.routed then ⟨false, .routingMissing, false⟩
        else if inp.classification ≠ .technical then ⟨false, .technicalRequired, false⟩
        else if !inp.dispositionRefValid then ⟨false, .dispositionRefInvalid, false⟩
        else if replayBlocked inp.replay then ⟨false, .replayForbidden, false⟩
        else if inp.custody ≠ .accepted then ⟨false, .custodyNotAccepted, false⟩
        else if !inp.retestVerified then ⟨false, .retestUnverified, false⟩
        else ⟨true, .ok, false⟩
    | .legacy | .unknown =>
        if !inp.normalResolveLegal then ⟨false, .normalResolveNotLegal, false⟩
        else if replayBlocked inp.replay then ⟨false, .replayForbidden, false⟩
        else if !inp.retestVerified then ⟨false, .retestUnverified, false⟩
        else ⟨true, .ok, false⟩

inductive ReadbackGateState where
  | none
  | humanRequired
  | delivered
  | answered
  deriving DecidableEq, Repr

structure HumanReadback where
  status : DetailStatus
  gateState : ReadbackGateState
  hasDeliveryProof : Bool
  hasAnswerProof : Bool
  hasResolvedProof : Bool
  hasCompletedProof : Bool
  deriving DecidableEq, Repr

structure HumanStages where
  requested : Bool
  delivered : Bool
  answered : Bool
  resolved : Bool
  completed : Bool
  deriving DecidableEq, Repr

def evaluateHumanReadback (rb : HumanReadback) : HumanStages :=
  { requested := decide (rb.status = .humanRequired ∨ rb.gateState = .humanRequired)
    delivered := decide (rb.gateState = .delivered ∨ rb.hasDeliveryProof = true)
    answered := decide (rb.gateState = .answered ∨ rb.hasAnswerProof = true)
    resolved := decide (rb.status = .resolved ∨ rb.hasResolvedProof = true)
    completed := rb.hasCompletedProof }

-- ============================================================================
-- Theorems
-- ============================================================================

theorem legacy_never_managed_classify (inp : ActionInput) (h : inp.cohort = .legacy) :
    (evaluateClassify inp).ok = false := by
  simp [evaluateClassify, h]

theorem unknown_never_managed_classify (inp : ActionInput) (h : inp.cohort = .unknown) :
    (evaluateClassify inp).ok = false := by
  simp [evaluateClassify, h]

theorem legacy_never_managed_custody (inp : ActionInput) (h : inp.cohort = .legacy) :
    (evaluateCustodyAction inp).ok = false := by
  simp [evaluateCustodyAction, h]

theorem unknown_never_managed_custody (inp : ActionInput) (h : inp.cohort = .unknown) :
    (evaluateCustodyAction inp).ok = false := by
  simp [evaluateCustodyAction, h]

theorem non_managed_never_auto_escalates (inp : ActionInput) (h : inp.cohort ≠ .managed) :
    (evaluateAutoEscalate inp).ok = false := by
  cases hc : inp.cohort with
  | managed => exact absurd hc h
  | legacy => simp [evaluateAutoEscalate, hc]
  | unknown => simp [evaluateAutoEscalate, hc]

theorem forbidden_trigger_never_auto_escalates (inp : ActionInput)
    (h : inp.forbiddenTriggerOnly = true) :
    (evaluateAutoEscalate inp).ok = false := by
  unfold evaluateAutoEscalate
  cases inp.cohort with
  | legacy => rfl
  | unknown => rfl
  | managed =>
      split
      · rfl
      · split
        · rfl
        · split
          · rfl
          · split
            · split <;> rfl
            · split
              · split <;> rfl
              · simp [h]

theorem auto_escalate_ok_requires_all_managed_personal_decision_gates (inp : ActionInput)
    (hok : (evaluateAutoEscalate inp).ok = true) :
    inp.cohort = .managed ∧
    inp.hasAccess = true ∧
    inp.status = .ownerPending ∧
    inp.gapPresent = false ∧
    inp.now < inp.deadline ∧
    inp.routed = true ∧
    inp.classification = .personalDecision ∧
    inp.forbiddenTriggerOnly = false ∧
    inp.dispositionRefValid = true ∧
    inp.questionValid = true ∧
    inp.recipientActive = true := by
  unfold evaluateAutoEscalate at hok
  cases hc : inp.cohort with
  | legacy => simp [hc] at hok
  | unknown => simp [hc] at hok
  | managed =>
      simp only [hc] at hok
      by_cases hacc : inp.hasAccess = true
      · by_cases hst : inp.status = .ownerPending
        · by_cases hgap : inp.gapPresent = false
          · by_cases hdl : inp.now < inp.deadline
            · have hnd : ¬ (inp.deadline ≤ inp.now) := by omega
              by_cases hrt : inp.routed = true
              · by_cases hcl : inp.classification = .personalDecision
                · by_cases hft : inp.forbiddenTriggerOnly = false
                  · by_cases hdv : inp.dispositionRefValid = true
                    · by_cases hqv : inp.questionValid = true
                      · by_cases hra : inp.recipientActive = true
                        · exact ⟨rfl, hacc, hst, hgap, hdl, hrt, hcl, hft, hdv, hqv, hra⟩
                        · simp [hacc, hst, hgap, hnd, hrt, hcl, hft, hdv, hqv, hra] at hok
                      · simp [hacc, hst, hgap, hnd, hrt, hcl, hft, hdv, hqv] at hok
                    · simp [hacc, hst, hgap, hnd, hrt, hcl, hft, hdv] at hok
                  · simp [hacc, hst, hgap, hnd, hrt, hcl, hft] at hok
                · simp [hacc, hst, hgap, hnd, hrt, hcl] at hok
                  split at hok <;> cases hok
              · simp [hacc, hst, hgap, hnd, hrt] at hok
                split at hok <;> cases hok
            · have hle : inp.deadline ≤ inp.now := by omega
              simp [hacc, hst, hgap, hle] at hok
          · simp [hacc, hst, hgap] at hok
        · simp [hacc, hst] at hok
      · simp [hacc] at hok

theorem replay_blocker_forbids_pre_resolve_all_cohorts (inp : ActionInput)
    (hblock : replayBlocked inp.replay = true) :
    (evaluatePreResolve inp).ok = false := by
  unfold evaluatePreResolve
  split
  · rfl
  · split
    · rfl
    · split
      · rfl
      · cases inp.cohort with
        | managed =>
            split
            · rfl
            · split
              · rfl
              · split
                · rfl
                · simp [hblock]
        | legacy =>
            split
            · rfl
            · simp [hblock]
        | unknown =>
            split
            · rfl
            · simp [hblock]

theorem unverified_retest_forbids_pre_resolve_all_cohorts (inp : ActionInput)
    (hretest : inp.retestVerified = false) :
    (evaluatePreResolve inp).ok = false := by
  unfold evaluatePreResolve
  split
  · rfl
  · split
    · rfl
    · split
      · rfl
      · cases inp.cohort with
        | managed =>
            split
            · rfl
            · split
              · rfl
              · split
                · rfl
                · split
                  · rfl
                  · split
                    · rfl
                    · simp [hretest]
        | legacy =>
            split
            · rfl
            · split
              · rfl
              · simp [hretest]
        | unknown =>
            split
            · rfl
            · split
              · rfl
              · simp [hretest]

theorem waiting_custody_forbids_managed_pre_resolve (inp : ActionInput)
    (hm : inp.cohort = .managed) (hw : inp.custody ≠ .accepted) :
    (evaluatePreResolve inp).ok = false := by
  unfold evaluatePreResolve
  split
  · rfl
  · split
    · rfl
    · split
      · rfl
      · simp only [hm]
        split
        · rfl
        · split
          · rfl
          · split
            · rfl
            · split
              · rfl
              · simp [hw]

theorem deadline_forbids_pre_resolve_all_cohorts (inp : ActionInput)
    (hdead : inp.deadline ≤ inp.now) :
    (evaluatePreResolve inp).ok = false := by
  unfold evaluatePreResolve
  split
  · rfl
  · split
    · rfl
    · simp [hdead]

theorem managed_pre_resolve_ok_requires_technical_custody_retest_and_no_replay_blocker
    (inp : ActionInput) (hm : inp.cohort = .managed)
    (hok : (evaluatePreResolve inp).ok = true) :
    inp.classification = .technical ∧
    inp.dispositionRefValid = true ∧
    replayBlocked inp.replay = false ∧
    inp.custody = .accepted ∧
    inp.retestVerified = true := by
  unfold evaluatePreResolve at hok
  by_cases hacc : inp.hasAccess = true
  · by_cases hst : inp.status = .ownerPending
    · by_cases hgap : inp.gapPresent = false
      · by_cases hdl : inp.now < inp.deadline
        · have hnd : ¬ (inp.deadline ≤ inp.now) := by omega
          simp only [hacc, Bool.not_true, Bool.false_eq_true, ↓reduceIte, hst, ne_eq, not_true_eq_false,
            hgap, hnd, decide_false, Bool.or_self, hm] at hok
          by_cases hrt : inp.routed = true
          · by_cases hcl : inp.classification = .technical
            · by_cases hdv : inp.dispositionRefValid = true
              · by_cases hrb : replayBlocked inp.replay = false
                · by_cases hcu : inp.custody = .accepted
                  · by_cases hrv : inp.retestVerified = true
                    · exact ⟨hcl, hdv, hrb, hcu, hrv⟩
                    · simp [hrt, hcl, hdv, hrb, hcu, hrv] at hok
                  · simp [hrt, hcl, hdv, hrb, hcu] at hok
                · simp [hrt, hcl, hdv, hrb] at hok
              · simp [hrt, hcl, hdv] at hok
            · simp [hrt, hcl] at hok
          · simp [hrt] at hok
        · have hle : inp.deadline ≤ inp.now := by omega
          simp [hacc, hst, hgap, hle] at hok
      · simp [hacc, hst, hgap] at hok
    · simp [hacc, hst] at hok
  · simp [hacc] at hok

theorem write_ack_alone_never_proves_human_stages :
    evaluateHumanReadback ⟨.ownerPending, .none, false, false, false, false⟩ =
      ⟨false, false, false, false, false⟩ := by
  rfl

theorem auto_escalate_never_creates_generic_governance (inp : ActionInput) :
    (evaluateAutoEscalate inp).createsGenericGovernance = false := by
  unfold evaluateAutoEscalate
  cases inp.cohort with
  | legacy => rfl
  | unknown => rfl
  | managed =>
      split
      · rfl
      · split
        · rfl
        · split
          · rfl
          · split
            · split <;> rfl
            · split
              · split <;> rfl
              · split
                · rfl
                · split
                  · rfl
                  · split
                    · rfl
                    · split <;> rfl

theorem pre_resolve_never_creates_generic_governance (inp : ActionInput) :
    (evaluatePreResolve inp).createsGenericGovernance = false := by
  unfold evaluatePreResolve
  split
  · rfl
  · split
    · rfl
    · split
      · rfl
      · cases inp.cohort with
        | managed =>
            split
            · rfl
            · split
              · rfl
              · split
                · rfl
                · split
                  · rfl
                  · split
                    · rfl
                    · split <;> rfl
        | legacy =>
            split
            · rfl
            · split
              · rfl
              · split <;> rfl
        | unknown =>
            split
            · rfl
            · split
              · rfl
              · split <;> rfl

end OwnerFollowupDisposition
