import Std

/- Equality here is equality after scoped decoding and checking exact native
   bytes against the fixed manifest. The caller must establish that decoding
   is lossless. Retries have a new release, even for an identical page. -/
namespace WTI

structure Frame (T A : Type) where
  tag : T
  offset : Nat
  value : List A
  release : Nat

variable {T A : Type} {tag : T} {wire seen : List (List A)} {history : List (Frame T A)}

inductive Pages (scope : T) (expected : List (List A)) :
    List (Frame T A) → List (List A) → Prop where
  | start : Pages scope expected [] []
  | advance {log priorPages} (f : Frame T A) : Pages scope expected log priorPages →
    f.tag = scope → f.offset = priorPages.length → expected[f.offset]? = some f.value →
    Pages scope expected (log ++ [f]) (priorPages ++ [f.value])
  | repeatPage {log priorPages} (f : Frame T A) : Pages scope expected log priorPages →
    f.tag = scope → f.offset < priorPages.length → expected[f.offset]? = some f.value →
    Pages scope expected (log ++ [f]) priorPages

theorem received_prefix (p : Pages tag wire history seen) :
    seen.length ≤ wire.length ∧ wire.take seen.length = seen := by
  induction p with
  | start => simp
  | repeatPage _ _ _ _ _ ih => exact ih
  | @advance log priorPages f _ _ idx read ih =>
    rw [idx] at read
    have bound := (List.getElem?_eq_some_iff.mp read).choose
    simp only [List.length_append,List.length_singleton]
    exact ⟨bound,by rw [List.take_add_one,ih.2,read]; rfl⟩

theorem frame_bound (p : Pages tag wire history seen) (f : Frame T A) (mem : f ∈ history) :
    f.tag = tag ∧ f.offset < seen.length ∧ wire[f.offset]? = some f.value := by
  induction p with
  | start => simp at mem
  | advance g _ tg idx read ih =>
    simp only [List.length_append,List.length_singleton]
    rcases List.mem_append.mp mem with prior | now
    · obtain ⟨t,b,r⟩ := ih prior
      exact ⟨t, Nat.lt_succ_of_lt b, r⟩
    · rw [List.mem_singleton.mp now]
      exact ⟨tg,by rw [idx]; omega,read⟩
  | repeatPage g _ tg idx read ih =>
    rcases List.mem_append.mp mem with prior | now
    · exact ih prior
    · rw [List.mem_singleton.mp now]; exact ⟨tg,idx,read⟩

theorem page_witness (p : Pages tag wire history seen) (i : Nat) (idx : i < seen.length) :
    ∃ f ∈ history, f.offset = i := by
  induction p with
  | start => simp at idx
  | repeatPage _ _ _ _ _ ih =>
    obtain ⟨f,mem,e⟩ := ih idx
    exact ⟨f,List.mem_append_left _ mem,e⟩
  | @advance log priorPages f _ _ off _ ih =>
    simp only [List.length_append,List.length_singleton] at idx
    by_cases step : i < priorPages.length
    · obtain ⟨g,mem,e⟩ := ih step
      exact ⟨g,List.mem_append_left _ mem,e⟩
    · exact ⟨f,by simp,by omega⟩

theorem eof_exact (p : Pages tag wire history seen) (eof : wire[seen.length]? = none) :
    seen = wire := by
  obtain ⟨_,eq⟩ := received_prefix p
  rw [List.take_of_length_le (List.getElem?_eq_none_iff.mp eof)] at eq
  exact eq.symm

theorem no_premature_eof (p : Pages tag wire history seen) {i} (remaining : i < wire.length)
    (missing : ∀ f ∈ history, f.offset ≠ i) : wire[seen.length]? ≠ none := by
  intro eof
  rw [← eof_exact p eof] at remaining
  obtain ⟨f,mem,id⟩ := page_witness p i remaining
  exact missing f mem id

/-- A complete schedule exists for every finite wire. This is not fairness
    of actual transports and says nothing about the availability of grants. -/
theorem finite_transport (tag : T) (wire : List (List A)) (n : Nat) (bound : n ≤ wire.length) :
    ∃ log, Pages tag wire log (wire.take n) := by
  induction n with
  | zero => exact ⟨[],by simp; exact .start⟩
  | succ n ih =>
    obtain ⟨prior,good⟩ := ih (by omega)
    have lt : n < wire.length := bound
    let f : Frame T A := ⟨tag,n,wire[n],n⟩
    rw [List.take_succ_eq_append_getElem lt]
    refine ⟨_,.advance f good rfl ?_ ?_⟩
    · simp [f,Nat.min_eq_left (Nat.le_of_lt lt)]
    · exact List.getElem?_eq_some_iff.mpr ⟨lt,rfl⟩

end WTI
