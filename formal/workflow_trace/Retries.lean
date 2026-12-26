import Intervals

/- One logical POST, newest physical invocation first. A tool, a GET, a
   model call and a new WEC attempt are different intervals. Eligibility for
   resending is an independent authority decision. A bare status number or a
   lost acknowledgement does not supply proof of non-application. -/
namespace WTI

inductive Disposition where
  | declined
  | unknown
  | applied (command : Nat)
  deriving DecidableEq

structure Send where
  invocation : Nat
  generation : Nat
  previous : Option Nat
  operation : Nat
  input : List UInt8
  reply : Option (List UInt8)
  decision : Disposition

inductive Attempts (op : Nat) (original : List UInt8) : List Send → Prop where
  | first (f : Send) : f.generation = 1 → f.previous = none →
      f.operation = op → f.input = original → Attempts op original [f]
  | retry {p : Send} {earlier} (f : Send) : Attempts op original (p :: earlier) →
      p.decision = .declined → f.generation = p.generation + 1 →
      f.previous = some p.invocation → f.invocation ∉ (p :: earlier).map Send.invocation →
      f.operation = op → f.input = original → Attempts op original (f :: p :: earlier)

variable {op : Nat} {original : List UInt8} {xs rest : List Send} {last : Send}

theorem distinct_sends (valid : Attempts op original xs) : (xs.map Send.invocation).Nodup := by
  induction valid with
  | first => simp
  | retry _ _ _ _ _ fresh _ _ ih => exact List.nodup_cons.mpr ⟨fresh,ih⟩

theorem same_request (valid : Attempts op original xs) :
    ∀ s ∈ xs, s.operation = op ∧ s.input = original := by
  induction valid with
  | first f _ _ e raw => simpa using And.intro e raw
  | retry f _ _ _ _ _ e raw ih =>
    intro s mem
    rcases List.mem_cons.mp mem with eq | prior
    · rw [eq]; exact ⟨e,raw⟩
    · exact ih s prior

theorem earlier_declined (valid : Attempts op original xs) :
    ∀ s ∈ xs.tail, s.decision = .declined := by
  induction valid with
  | first => simp
  | retry f prev rejected _ _ _ _ _ ih =>
    intro s mem
    rcases List.mem_cons.mp mem with eq | prior
    · rw [eq]; exact rejected
    · exact ih s prior

theorem no_second_applied (valid : Attempts op original xs)
    {x y} (first : x ∈ xs) (second : y ∈ xs) (k l : Nat)
    (applied : x.decision = .applied k) (other : y.decision = .applied l) :
    x = y ∧ k = l := by
  cases xs with
  | nil => simp at first
  | cons s tail =>
    rcases List.mem_cons.mp first with rfl | mem
    · rcases List.mem_cons.mp second with rfl | mem'
      · exact ⟨rfl, Disposition.applied.inj (applied.symm.trans other)⟩
      · rw [earlier_declined valid y mem'] at other; contradiction
    · rw [earlier_declined valid x mem] at applied; contradiction

theorem no_retry_on_unknown {next} (unresolved : last.decision = .unknown) :
    ¬Attempts op original (next :: last :: rest) := by
  intro valid
  rw [earlier_declined valid last (by simp)] at unresolved
  contradiction

theorem exact_generation (valid : Attempts op original xs) :
    ∀ s, xs.head? = some s → s.generation = xs.length := by
  induction valid with
  | first f one _ _ _ => simpa using one
  | @retry p earlier f _ _ advance _ _ _ _ ih =>
    have eq := ih p rfl
    simp [advance,eq]

/-- Conditional preservation from a native operation interval through the
    same verified delivery. No duplicate retry can be hidden by collapsing
    equal inputs, and an earlier unknown cannot silently become a refusal. -/
theorem delivered_attempts {K V : Type} [BEq K] [LawfulBEq K]
    {c : Cut K V} {s : Interval K} (ok : Verified c) (sealed : Sealed c.native s)
    (decode : V → Send)
    (valid : Attempts op original
      ((List.range s.bound).map (fun i => decode (c.native.fact (s.slot i)))).reverse) :
    let history := (((orderedRead c (slots s)).filterMap id).map decode).reverse
    Attempts op original history ∧ (history.map Send.invocation).Nodup ∧
      (∀ x ∈ history, x.operation = op ∧ x.input = original) ∧
      ∀ x ∈ history.tail, x.decision = .declined := by
  rw [ordered_interval ok sealed]
  let f := fun i => c.native.fact (s.slot i)
  have eq : (List.range s.bound).map (fun i => some (c.native.fact (s.slot i))) =
      ((List.range s.bound).map f).map some := by rw [List.map_map]; rfl
  rw [eq,List.filterMap_map]
  simp only [Function.comp_def,id_eq,List.filterMap_some,List.map_map]
  exact ⟨valid,distinct_sends valid,same_request valid,earlier_declined valid⟩

end WTI
