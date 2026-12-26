import Schedule

/- Executable oracles for two different comparisons.
   gateOK is a projection of the final decision after native validation.
   paired checks the extra observations promised by the two-agent experiment.
   Neither operator creates a Verified proof from a sanitized public record. -/
namespace WTI

structure Delta where
  expected : Nat
  observed : Nat
  members : Nat
  missing : Nat
  unexpected : Nat
  conflicting : Nat

def exactUnit (partition : Bool) (d : Delta) : Bool :=
  d.expected > 0 && d.members > 0 && d.expected == d.observed &&
  (partition || d.members == d.expected) &&
  d.missing + d.unexpected + d.conflicting == 0

structure Claims where
  full : Bool
  protectedAll : Bool
  finalCut : Bool
  known : Bool
  structural : Bool
  exact : Bool
  material : Bool
  disclosed : Bool
  settled : Bool
  gaps : Nat
  core : Delta
  harness : Delta
  svc : Delta
  members : Nat
  bytes : Nat
  partitions : Nat
  groups : Nat
  obligations : Nat

def admissible (p : Claims) : Bool :=
  p.full && p.protectedAll && p.finalCut && p.known && p.structural && p.exact &&
  p.material && p.disclosed && p.settled && p.gaps == 0 &&
  exactUnit false p.core && exactUnit false p.harness && exactUnit true p.svc &&
  p.members == p.core.members + p.harness.members + p.svc.members &&
  p.partitions > 0 && p.groups > 0 && p.obligations > 0

structure Seal where
  actualPages : Nat
  boundPages : Nat
  verifiedBytes : Nat
  verifiedMembers : Nat
  eof : Bool
  bound : Bool
  spentReceipt : Bool
  spentDelivery : Bool
  authorizedBefore : Bool
  available : Bool
  unexpired : Bool
  audit : Bool
  authorizedAfter : Bool

def released (c : Claims) (s : Seal) : Bool :=
  s.actualPages > 0 && s.actualPages == s.boundPages &&
  s.verifiedBytes == c.bytes && s.verifiedMembers == c.members &&
  s.eof && s.bound && s.spentReceipt && s.spentDelivery && s.authorizedBefore &&
  s.available && s.unexpired && s.audit && s.authorizedAfter

def gateOK (c : Claims) (s : Seal) := admissible c && released c s

theorem stale_or_early (c : Claims) (s : Seal)
    (bad : s.authorizedAfter = false ∨ s.actualPages < s.boundPages ∨ s.eof = false ∨
           s.spentReceipt = false ∨ c.gaps > 0 ∨ c.known = false ∨ c.finalCut = false) :
    gateOK c s = false := by
  cases eq : gateOK c s with
  | false => rfl
  | true =>
    simp only [gateOK,admissible,released,Bool.and_eq_true,beq_iff_eq] at eq
    rcases bad with h | h | h | h | h | h | h <;> simp_all

theorem delta_zero {u d} (checked : exactUnit u d = true) :
    d.missing = 0 ∧ d.unexpected = 0 ∧ d.conflicting = 0 ∧ d.expected = d.observed := by
  simp only [exactUnit,Bool.and_eq_true,beq_iff_eq] at checked
  omega

/-- All fields are sanitized observations. Values on the right of each
    equation come from the independent participant, session, network,
    operation or release evidence, not the reader's complete bit. -/
structure Trial where
  claims : Option Claims
  pending : Nat
  sessions : Nat
  nativeRows : List Nat
  lines : Nat
  turns : Nat
  launched : Nat
  tools : Nat
  entered : Nat
  sends : Nat
  observedSends : Nat
  requests : Nat
  retries : Nat
  failures : Nat
  statuses : List Nat
  handoffs : Nat
  serviceCalls : Nat
  pages : Nat
  delivered : Nat
  committed : Nat
  audited : Nat
  receipts : List Nat
  confirmed : Bool
  sameContent : Bool
  separateDeliveries : Bool
  auditChecked : Bool
  previewPending : Bool

/-- The isolated schedule retries exactly the first n logical requests.
    The native observations and the declared retry budget must both agree.
    The full program is not restricted to this lab schedule. -/
def orderedCalls (t : Trial) : Bool :=
  t.launched ≤ 3 && t.retries ≤ 4 && t.entered == 2 && t.retries == t.failures &&
  t.statuses == (List.replicate t.retries [503,200]).flatten ++
    List.replicate (t.launched + t.entered - t.retries) 200

def matchesSources (p : Claims) (t : Trial) : Bool :=
  t.sessions == t.nativeRows.length && t.sessions == 2 && t.lines == t.nativeRows.sum &&
  t.turns == t.launched && t.tools == t.entered && t.tools == 2 && t.sends == t.observedSends &&
  t.requests == t.statuses.length && t.retries == t.statuses.count 503 &&
  t.requests == t.turns + t.tools + t.retries &&
  p.obligations == t.handoffs + t.serviceCalls && orderedCalls t && t.nativeRows.all (· > 0)

/-- In this experiment two full reads each release the manifest, every page
    and the close. One extra inspect is performed under the same handle. -/
def signedTwice (t : Trial) :=
  t.receipts.length == 2 && decide t.receipts.Nodup && t.audited == 2 &&
  t.committed == t.delivered && t.delivered == 2 * (t.pages + 2) + 1 && t.pages > 0 &&
  t.confirmed && t.sameContent && t.separateDeliveries && t.auditChecked && t.previewPending

def paired (t : Trial) : Bool :=
  match t.claims with
  | none => false
  | some p => t.pending == 0 && admissible p && matchesSources p t && signedTwice t

theorem paired_conservation {t : Trial} (accepted : paired t = true) :
    t.pending = 0 ∧ t.requests = t.statuses.length ∧
    t.requests = t.launched + t.entered + t.statuses.count 503 ∧
    t.lines = t.nativeRows.sum ∧ t.receipts.Nodup ∧ t.receipts.length = 2 ∧
    t.committed = 2 * t.pages + 5 := by
  cases h : t.claims with
  | none => simp [paired,h] at accepted
  | some p =>
    simp only [paired,h,matchesSources,signedTwice,Bool.and_eq_true,beq_iff_eq,
      decide_eq_true_eq] at accepted
    obtain ⟨⟨⟨pending,_⟩,fromSource⟩,signed⟩ := accepted
    refine ⟨pending,by omega,by omega,by omega,?_,by omega,by omega⟩
    simp_all

/-- A sum and the number of sessions do not bind the line count of each.
    This is a limitation of the public projection, not of the private census. -/
theorem balanced_rows_indistinguishable (t : Trial) :
    paired {t with nativeRows := [1,3]} = paired {t with nativeRows := [2,2]} := by
  cases h : t.claims <;> simp [paired,h,matchesSources,signedTwice,orderedCalls]

theorem no_receipt_stays_partial (t : Trial) (missing : t.receipts = []) : paired t = false := by
  cases h : paired t with
  | false => rfl
  | true =>
    have n := (paired_conservation h).2.2.2.2.2.1
    simp [missing] at n

/-- Timed comparison against deliver / createAccess. Real installations
    also require the live policy, attachment and old-writer interlocks.
    Under a machine-controlled clock the 50ms handoff margin is strict. -/
def windowOK (limits : List Nat) (clock : Nat) (connected current active available : Bool) : Bool :=
  limits.length == 3 && limits.all (fun expiry => clock + 50 < expiry) &&
  connected && current && active && available

theorem before_every_hold {limits clock on fresh live can}
    (releasedNow : windowOK limits clock on fresh live can = true) :
    ∀ bound ∈ limits, clock < bound := by
  simp only [windowOK,Bool.and_eq_true,List.all_eq_true,decide_eq_true_eq] at releasedNow
  obtain ⟨⟨⟨⟨⟨_,all⟩,_⟩,_⟩,_⟩,_⟩ := releasedNow
  intro limit mem
  have := all limit mem
  omega

theorem actual_handoff_margin :
    windowOK [2000,1000,2000] 949 true true true true = true ∧
    windowOK [2000,1000,2000] 950 true true true true = false ∧
    windowOK [2000,1000,2000] 1000 true true true true = false := by decide

def censusBits : List Bool :=
  smallCensuses.flatMap fun xs => smallCensuses.map (censusOK xs)

def graphBits : List Bool := (List.range 512).map onThree

def bits (xs : List Bool) : String :=
  String.mk (xs.map fun x => if x then '1' else '0')

end WTI
