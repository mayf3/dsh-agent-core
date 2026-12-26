import Journal

/- Times and epochs here are ordinals, not API identifiers. An epoch orders
   non-reused incarnations, even if its public name is opaque. A gate is the
   unique serial exit of one protected domain. An unobserved path around
   that exit invalidates the model. The Auth issuer never receives payloads. -/
namespace WTI

structure Scope where
  epoch : Nat
  tenant : Nat
  root : Nat
  actor : Nat
  client : Nat
  recipient : Nat
  purpose : Nat
  view : Nat
  policy : Nat
  delivery : Nat
  barrier : Nat
  deriving DecidableEq

structure Tag where
  scope : Scope
  snapshot : Nat
  manifest : Nat
  deriving DecidableEq

inductive Transfer where
  | page (ordinal : Nat)
  | receipt
  deriving DecidableEq

structure Target where
  tag : Tag
  part : Transfer
  deriving DecidableEq

inductive Hop where
  | source (p : Producer) (key : Scope)
  | hold (p : Producer) (value : Target)
  | reader (value : Target)
  deriving DecidableEq

def who : Hop → Scope
  | .source _ k => k
  | .hold _ v | .reader v => v.tag.scope

structure Request where
  via : Hop
  serial : Nat
  deriving DecidableEq

/-- Independent judgments at the *actual* irreversible handoff. Includes
    offline ticket, current resource policy, durable audit and lease bounds.
    offline checks only the issuer's claims, not a Trace root or snapshot. -/
structure Authority where
  offline : Nat → Nat → Nat → Prop
  permits : Hop → Nat → Prop
  audited : Request → Prop
  expiry : Hop → Nat
  lease : Producer → Target → Nat → Nat
  connected : Producer → Target → Nat → Nat → Prop
  drained : Nat → Prop
  qualifiedReopen : Nat → Prop

structure Clearance (a : Authority) (r : Request) (now : Nat) : Prop where
  token : a.offline (who r.via).client (who r.via).actor now
  current : a.permits r.via now
  durable : a.audited r
  fresh : now < a.expiry r.via

/-- Source clock, signed per-range hold and resource policy must remain
    valid at the very instant of the irreversible release. Disconnection
    or loss of this exact lease prevents its use. -/
structure Effective (a : Authority) (p : Producer) (v : Target) (id atTime : Nat) : Prop where
  snapshot : atTime < a.expiry (.source p v.tag.scope)
  permitted : a.permits (.source p v.tag.scope) atTime
  range : atTime < a.expiry (.hold p v)
  policy : a.permits (.hold p v) atTime
  held : atTime < a.lease p v id
  attached : a.connected p v id atTime

inductive Mode where
  | active | stopping | closed
  deriving DecidableEq

structure Gate where
  epoch : Nat
  mode : Mode
  spent : List Nat
  loaded : List (Producer × Scope)
  holds : List (Producer × Target × Nat)
  pending : Option Request
  clock : Nat

def freshGate (e : Nat) : Gate := ⟨e,.active,[],[],[],none,0⟩
def disabled (s : Gate) : Gate := { s with mode := .stopping, pending := none, holds := [], loaded := [] }
def Live (s : Gate) (r : Request) : Prop :=
  s.mode = .active ∧ (who r.via).epoch = s.epoch ∧ r.serial ∉ s.spent

def afterSend (s : Gate) (r : Request) : Gate :=
  { s with spent := r.serial :: s.spent, holds := [], pending := none }

/-- Staging binds the barrier and source scope, never a future global
    manifest. Each subsequent hold binds the selected target and range. -/
inductive Step (a : Authority) : Gate → Option Request → Gate → Prop where
  | fetch {s : Gate} (p : Producer) (k : Scope) (id : Nat) :
    s.pending = none → Live s ⟨.source p k,id⟩ → Clearance a ⟨.source p k,id⟩ s.clock →
    Step a s (some ⟨.source p k,id⟩) {s with spent := id :: s.spent, loaded := (p,k) :: s.loaded}
  | source {s : Gate} (p : Producer) (t : Target) (id : Nat) :
    s.pending = none → Live s ⟨.hold p t,id⟩ → Clearance a ⟨.hold p t,id⟩ s.clock →
    (p,t.tag.scope) ∈ s.loaded →
    Step a s (some ⟨.hold p t,id⟩) {s with spent := id :: s.spent, holds := (p,t,id) :: s.holds}
  | reserve {s : Gate} (t : Target) (id : Nat) :
    s.pending = none → Live s ⟨.reader t,id⟩ → Clearance a ⟨.reader t,id⟩ s.clock →
    Step a s none {s with pending := some ⟨.reader t,id⟩}
  | release {s : Gate} (t : Target) (id : Nat) :
    s.pending = some ⟨.reader t,id⟩ → Live s ⟨.reader t,id⟩ → Clearance a ⟨.reader t,id⟩ s.clock →
    (∀ p, ∃ holdId, (p,t,holdId) ∈ s.holds ∧ Effective a p t holdId s.clock) →
    Step a s (some ⟨.reader t,id⟩) (afterSend s ⟨.reader t,id⟩)
  | tick (s : Gate) (time : Nat) : s.clock ≤ time → Step a s none {s with clock := time}
  | stop (s) : Step a s none (disabled s)
  | close {s : Gate} : s.mode = .stopping → a.drained s.epoch →
    Step a s none {s with mode := .closed}
  | renew {s : Gate} {e} : s.mode = .closed → s.epoch < e → a.qualifiedReopen e →
    Step a s none {freshGate e with spent := s.spent, clock := s.clock}

inductive Path (a : Authority) : Gate → List Request → Gate → Prop where
  | stay (s) : Path a s [] s
  | more {s h b} {o : Option Request} {t} : Path a s h b → Step a b o t → Path a s (h ++ o.toList) t

variable {a : Authority} {s b t : Gate} {h : List Request} {o : Option Request} {r : Request}

theorem actual_recheck (step : Step a s (some r) t) :
    Live s r ∧ Clearance a r s.clock ∧ r.serial ∈ t.spent := by
  cases step with
  | fetch _ _ _ _ live valid | source _ _ _ _ live valid _ | release _ _ _ live valid _ =>
    exact ⟨live,valid,by simp [afterSend]⟩

theorem nondecreasing (step : Step a s o t) : s.clock ≤ t.clock := by
  cases step with
  | tick _ le => exact le
  | fetch | source | reserve | release | stop | close | renew => exact Nat.le_refl _

theorem release_before_expiry (path : Path a s h t) :
    s.clock ≤ t.clock ∧ ∀ q ∈ h, s.clock < a.expiry q.via := by
  induction path with
  | stay => simp
  | @more _ _ msg _ _ step ih =>
    refine ⟨Nat.le_trans ih.1 (nondecreasing step),?_⟩
    intro q mem
    rcases List.mem_append.mp mem with prev | last
    · exact ih.2 q prev
    · cases msg with
      | none => simp at last
      | some req =>
        rw [List.mem_singleton.mp last]
        exact Nat.lt_of_le_of_lt ih.1 (actual_recheck step).2.1.fresh

def Retired (epoch : Nat) (g : Gate) :=
  epoch < g.epoch ∨ epoch = g.epoch ∧ g.mode ≠ .active

theorem retirement_permanent (step : Step a s o t) {epoch} (old : Retired epoch s) :
    Retired epoch t := by
  cases step with
  | fetch | source | reserve | release | tick => exact old
  | stop | close =>
    rcases old with le | ⟨e,_⟩
    · exact .inl le
    · exact .inr ⟨e,by simp [disabled]⟩
  | renew _ lt _ =>
    exact .inl (Nat.lt_of_le_of_lt (old.elim Nat.le_of_lt (fun h => Nat.le_of_eq h.1)) lt)

theorem stopped_epoch_never_releases (path : Path a s h t) {epoch} (old : Retired epoch s) :
    Retired epoch t ∧ ∀ q ∈ h, (who q.via).epoch ≠ epoch := by
  induction path with
  | stay => exact ⟨old,by simp⟩
  | @more _ _ msg _ _ step ih =>
    refine ⟨retirement_permanent step ih.1,?_⟩
    intro q mem
    rcases List.mem_append.mp mem with prev | last
    · exact ih.2 q prev
    · cases msg with
      | none => simp at last
      | some req =>
        rw [List.mem_singleton.mp last]
        obtain ⟨live,eq,_⟩ := (actual_recheck step).1
        intro bad
        rcases ih.1 with lt | ⟨_,inactive⟩
        · omega
        · exact inactive live

theorem stop_cancels_buffer (s : Gate) (later : Path a (disabled s) h t) :
    (disabled s).pending = none ∧ ∀ q ∈ h, (who q.via).epoch ≠ s.epoch := by
  exact ⟨rfl,(stopped_epoch_never_releases later (epoch := s.epoch) (.inr ⟨rfl,by simp [disabled]⟩)).2⟩

theorem spent_permanent (step : Step a s o t) {k} (used : k ∈ s.spent) : k ∈ t.spent := by
  cases step <;> simp [afterSend,disabled,used]

theorem release_id_once (path : Path a s h t) :
    (h.map Request.serial).Nodup ∧ ∀ k ∈ h.map Request.serial, k ∈ t.spent := by
  induction path with
  | stay => simp
  | @more _ _ msg _ _ step ih =>
    cases msg with
    | none =>
      simp only [Option.toList_none,List.append_nil]
      exact ⟨ih.1,fun k mem => spent_permanent step (ih.2 k mem)⟩
    | some req =>
      obtain ⟨live,_,spent⟩ := actual_recheck step
      simp only [List.map_append,Option.toList_some,List.map_cons,List.map_nil]
      constructor
      · apply List.pairwise_append.mpr
        refine ⟨ih.1,by simp,?_⟩
        intro x hx y hy eq
        rw [eq,List.mem_singleton.mp hy] at hx
        exact live.2.2 (ih.2 _ hx)
      · intro k mem
        rcases List.mem_append.mp mem with prev | cur
        · exact spent_permanent step (ih.2 k prev)
        · rwa [List.mem_singleton.mp cur]

end WTI
