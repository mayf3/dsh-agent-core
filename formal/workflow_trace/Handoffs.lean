import Authorization
import Pages

namespace WTI

variable {a : Authority} {e : Nat} {s t : Gate} {h : List Request} {r : Request}

/-- First hop uses only the source scope. The per-range hold is a separate
    phase after the global manifest exists. Order is a property of the log. -/
def Fetched (a : Authority) (hist : List Request) (p : Producer) (k : Scope) : Prop :=
  ∃ id time, Request.mk (.source p k) id ∈ hist ∧ Clearance a ⟨.source p k,id⟩ time

theorem fetch_precedes (path : Path a (freshGate e) h s) :
    ∀ {p k}, (p,k) ∈ s.loaded → Fetched a h p k := by
  induction path with
  | stay => simp [freshGate]
  | @more _ mid _ _ _ step ih =>
    intro p k mem
    cases step with
    | fetch q ctx id _ _ checked =>
      rcases List.mem_cons.mp mem with eq | earlier
      · cases Prod.mk.inj eq
        subst q ctx
        exact ⟨id,mid.clock,by simp,checked⟩
      · obtain ⟨i,time,r,ok⟩ := ih earlier
        exact ⟨i,time,List.mem_append_left _ r,ok⟩
    | source | reserve | close | tick | release =>
      obtain ⟨id,time,r,ok⟩ := ih mem
      exact ⟨id,time,List.mem_append_left _ r,ok⟩
    | stop | renew => simp [disabled,freshGate] at mem

def PreviouslyHeld (a : Authority) (hist : List Request) (target : Target)
    (p : Producer) (id : Nat) : Prop :=
  ∃ earlier later time, hist = earlier ++ [⟨.hold p target,id⟩] ++ later ∧
    Fetched a earlier p target.tag.scope ∧ Clearance a ⟨.hold p target,id⟩ time

theorem previously_held_append {v : Target} {p id} (w : PreviouslyHeld a h v p id) (tail : List Request) :
    PreviouslyHeld a (h ++ tail) v p id := by
  obtain ⟨prev,after,now,eq,fetch,ok⟩ := w
  exact ⟨prev,after ++ tail,now,by simp only [eq,List.append_assoc],fetch,ok⟩

theorem source_before_hold (path : Path a (freshGate e) h s) :
    ∀ {p v i}, (p,v,i) ∈ s.holds → PreviouslyHeld a h v p i := by
  induction path with
  | stay => simp [freshGate]
  | @more log mid _ _ prior step ih =>
    intro p v i mem
    cases step with
    | source q target id _ _ checked loaded =>
      rcases List.mem_cons.mp mem with eq | earlier
      · simp only [Prod.mk.injEq] at eq
        obtain ⟨rfl,rfl,rfl⟩ := eq
        exact ⟨log,[],mid.clock,by simp,fetch_precedes prior loaded,checked⟩
      · exact previously_held_append (ih earlier) _
    | fetch | reserve | close | tick => exact previously_held_append (ih mem) _
    | stop | renew | release => simp [disabled,afterSend,freshGate] at mem

/-- Each exact hold is still effective at the same release point as the
    receiver. An earlier, subsequently expired ticket cannot substitute. -/
def TwoHops (a : Authority) (hist : List Request) (target : Target) (id : Nat) : Prop :=
  ∃ before later now, let out := Request.mk (.reader target) id
                      hist = before ++ [out] ++ later ∧ Clearance a out now ∧
                      ∀ p, ∃ key, PreviouslyHeld a before target p key ∧
                                    Effective a p target key now

theorem two_checked_hops (path : Path a (freshGate e) h t) {target id}
    (mem : Request.mk (.reader target) id ∈ h) :
    TwoHops a h target id := by
  induction path with
  | stay => simp at mem
  | @more log mid msg _ prior step ih =>
    rcases List.mem_append.mp mem with prev | last
    · obtain ⟨before,later,now,eq,ok,sources⟩ := ih prev
      exact ⟨before,later ++ msg.toList,now,by simp only [eq,List.append_assoc],ok,sources⟩
    · cases msg with
      | none => simp at last
      | some req =>
        have eq := List.mem_singleton.mp last
        subst req
        have ok := (actual_recheck step).2.1
        refine ⟨log,[],mid.clock,by simp,ok,?_⟩
        cases step with
        | release _ _ _ _ _ holds =>
          intro p
          obtain ⟨key,record,current⟩ := holds p
          exact ⟨key,source_before_hold prior record,current⟩

/-- Sending has stopped and old permits are invalid, but that alone never
    proves all in-flight work was accounted for. The interlock needs a
    separate drain witness before closing or moving to a later epoch. -/
theorem closed_with_evidence (path : Path a (freshGate e) h t)
    (closed : t.mode = .closed) : a.drained t.epoch := by
  induction path with
  | stay => contradiction
  | more _ step ih =>
    cases step with
    | fetch | source | reserve | release =>
      exact ih closed
    | tick => exact ih closed
    | stop | renew => contradiction
    | close _ drained => exact drained

theorem lost_drain_blocks_renewal (path : Path a (freshGate e) h t)
    (missing : ¬a.drained e) : t.epoch = e ∧ t.mode ≠ .closed := by
  induction path with
  | stay => simp [freshGate]
  | more _ step ih =>
    cases step with
    | fetch | source | reserve | release | tick => exact ih
    | stop => exact ⟨ih.1,by simp [disabled]⟩
    | close _ evidence => rw [ih.1] at evidence; contradiction
    | renew closed _ _ => exact (ih.2 closed).elim

theorem no_clearance_no_send (path : Path a (freshGate e) h t) {target id}
    (absent : ∀ now, ¬Clearance a ⟨.reader target,id⟩ now) :
    Request.mk (.reader target) id ∉ h := by
  intro mem
  obtain ⟨_,_,now,_,ok,_⟩ := two_checked_hops path mem
  exact absent now ok

def pageRequest {A : Type} (f : Frame Tag A) :=
  Request.mk (.reader ⟨f.tag,.page f.offset⟩) f.release

/-- Receipt is itself a distinct final release. All page releases are tied
    to actual requests in order. No release may be counted twice. -/
structure Delivered (a : Authority) (tag : Tag) (A : Type)
    (wire seen : List (List A)) (events : List (Frame Tag A))
    (log : List Request) (receiptId : Nat) (endState : Gate) : Prop where
  path : Path a (freshGate tag.scope.epoch) (log ++ [⟨.reader ⟨tag,.receipt⟩,receiptId⟩]) endState
  received : Pages tag wire events seen
  eventsBound : List.Sublist (events.map pageRequest) log
  eof : wire[seen.length]? = none
  sealed : endState.mode = .active
  sameEpoch : endState.epoch = tag.scope.epoch
  afterAudit : Clearance a ⟨.reader ⟨tag,.receipt⟩,receiptId⟩ endState.clock
  current : ∀ p, endState.clock < a.expiry (.source p tag.scope) ∧
    a.permits (.source p tag.scope) endState.clock

variable {A : Type} {tag : Tag} {wire seen : List (List A)}
  {events : List (Frame Tag A)} {id : Nat}

theorem authorized_receipt (ok : Delivered a tag A wire seen events h id t) :
    TwoHops a (h ++ [⟨.reader ⟨tag,.receipt⟩,id⟩]) ⟨tag,.receipt⟩ id ∧
    id ∉ h.map Request.serial := by
  constructor
  · exact two_checked_hops ok.path (by simp)
  · have nd := (release_id_once ok.path).1
    rw [List.map_append] at nd
    have disjoint := (List.pairwise_append.mp nd).2.2
    intro mem
    exact disjoint id mem id (by simp) rfl

theorem every_page_authorized (ok : Delivered a tag A wire seen events h id t)
    (i : Nat) (bound : i < wire.length) :
    ∃ f ∈ events, f.offset = i ∧ f.tag = tag ∧ wire[i]? = some f.value ∧
      TwoHops a (h ++ [⟨.reader ⟨tag,.receipt⟩,id⟩]) ⟨tag,.page i⟩ f.release := by
  have full := eof_exact ok.received ok.eof
  rw [← full] at bound
  obtain ⟨f,member,idx⟩ := page_witness ok.received i bound
  obtain ⟨key,_,atIndex⟩ := frame_bound ok.received f member
  rw [idx] at atIndex
  have sent := ok.eventsBound.subset (List.mem_map_of_mem (f := pageRequest) member)
  unfold pageRequest at sent
  rw [key,idx] at sent
  exact ⟨f,member,idx,key,atIndex,two_checked_hops ok.path (List.mem_append_left _ sent)⟩

end WTI
