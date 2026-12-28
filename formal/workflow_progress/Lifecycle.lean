import Std
/-!
Finite, pinned paths. Visits are fresh ordinals of service commits.
Verified inputs include binding to activation, issuer, definition and
revision. This model does not authenticate the producers of those facts.
-/
namespace WorkflowProgress
set_option autoImplicit false

structure Slot where
  domain : Nat
  origin : Nat
  purpose : Nat
  round : Nat
  deriving DecidableEq

structure Registration where
  instanceId : Nat
  definition : Nat
  payload : Nat
  deriving DecidableEq

abbrev Book := Slot → Option Registration

def register (b : Book) (k : Slot) (r : Registration) : Book :=
  fun j => if j = k ∧ b j = none then some r else b j

theorem noReplacement (b : Book) (k : Slot) (x y : Registration) :
    register (register b k x) k y = register b k x := by
  funext j
  by_cases eq : j = k
  · subst j
    cases h : b k <;> simp [register, h]
  · simp [register, eq]

theorem sibling (b : Book) (k j : Slot) (r : Registration) (different : j ≠ k) :
    register b k r j = b j := by simp [register, different]

structure Plan where
  slot : Slot
  registration : Registration
  height : Nat
  cap : Nat
  criterion : Nat
  signer : Nat
  deriving DecidableEq

inductive Phase
  | ready | reserved | issued | ended | uncertain | terminal | accepted
  deriving DecidableEq, Repr

-- An artifact identifies its service submission and versioned bytes.
-- The producer is established by the submission authority, never inferred
-- from the last local delivery or from a current-visit observation.
structure Artifact where
  submission : Nat
  producer : Nat
  digest : Nat
  deriving DecidableEq, Repr

structure State where
  visit : Nat
  version : Nat
  distance : Nat
  returns : Nat
  automatic : Nat
  grants : List Nat
  generation : Nat
  resumed : Bool
  phase : Phase
  artifact : Option Artifact
  deriving DecidableEq, Repr

def start (p : Plan) (returns : Nat) (grants : List Nat) : State :=
  ⟨0, 0, p.height, returns, p.cap, grants, 0, false, .ready, none⟩

structure Ticket where
  plan : Plan
  visit : Nat
  version : Nat
  generation : Nat
  deriving DecidableEq

def key (p : Plan) (s : State) : Ticket :=
  ⟨p, s.visit, s.version, s.generation⟩

structure Receipt where
  ticket : Ticket
  artifact : Artifact
  signer : Nat
  deriving DecidableEq

def sign (p : Plan) (s : State) (r : Receipt) : State :=
  if s.phase = .terminal ∧ r.ticket = key p s ∧
      s.artifact = some r.artifact ∧ p.signer = r.signer then
    { s with phase := .accepted }
  else s

theorem acceptance_iff (p : Plan) (s : State) (r : Receipt) (open_ : s.phase ≠ .accepted) :
    (sign p s r).phase = .accepted ↔
    s.phase = .terminal ∧ r.ticket = key p s ∧ s.artifact = some r.artifact ∧ p.signer = r.signer := by
  unfold sign
  split <;> simp_all

theorem staleArtifact (p : Plan) (s : State) (r : Receipt)
    (old : r.ticket.version < s.version) : sign p s r = s := by
  have bad : r.ticket ≠ key p s := by
    intro eq
    have := congrArg Ticket.version eq
    simp [key] at this
    omega
  simp [sign, bad]

-- The finite grant set is an analysis bound. A case ID by itself supplies
-- no proof of a post-baseline permission for the exact, settled attempt.
structure Evidence where
  live : Ticket → Prop
  finishedWithoutEffect : Ticket → Prop
  permit : Ticket → Nat → Prop
  transition : Ticket → Nat → Nat → Bool → Artifact → Prop
  signed : Receipt → Prop

def rank (p : Plan) (s : State) := s.returns * (p.height + 1) + s.distance

def fuel (p : Plan) (s : State) :=
  rank p s * (p.cap + 1) + s.automatic + s.grants.length +
    (if s.phase = .accepted then 0 else 1)

def bookRun (s : State) (id : Option Nat) : State :=
  { s with
    phase := .reserved, generation := s.generation + 1,
    resumed := id.isSome, automatic := if id.isSome then 0 else s.automatic - 1,
    grants := match id with | some k => s.grants.erase k | none => s.grants }

def advance (p : Plan) (s : State) (v d : Nat) (back : Bool) (digest : Artifact) : State :=
  { s with
    version := v, visit := s.visit + 1, distance := d, generation := 0,
    returns := if back then s.returns - 1 else s.returns, automatic := p.cap,
    resumed := false, phase := if d = 0 then .terminal else .ready,
    artifact := some digest }

def edge (p : Plan) (s : State) (d : Nat) (back : Bool) :=
  d ≤ p.height ∧ (if back then 0 < s.returns else d < s.distance)

theorem decreases (p : Plan) (s : State) (v d : Nat) (b : Bool) (a : Artifact)
    (legal : edge p s d b) : rank p (advance p s v d b a) < rank p s := by
  cases b
  · simp [rank, advance]
    exact legal.2
  · simp [edge] at legal
    obtain ⟨bound, hp⟩ := legal
    have split : s.returns = s.returns - 1 + 1 := by omega
    simp only [rank, advance, if_true]
    conv => rhs; rw [split, Nat.add_mul, Nat.one_mul]
    omega

inductive Event
  | observe | restart | acquire | consume (id : Nat) | fence | stop | lose
  | move (version distance : Nat) (back : Bool) (artifact : Artifact)
  | approve (r : Receipt)

-- The issued phase starts at the durable send fence. A crash between the
-- fence and invocation cannot confer permission to repeat the effect.
inductive Step (p : Plan) (e : Evidence) (s : State) : Event → State → Prop
  | observe : Step p e s .observe s
  | restart : Step p e s .restart s
  | acquire (live : e.live (key p s))
      (ready : s.phase = .ready ∨ (s.phase = .ended ∧ s.resumed = false))
      (credit : 0 < s.automatic) : Step p e s .acquire (bookRun s none)
  | consume (i : Nat) (live : e.live (key p s)) (ended : s.phase = .ended)
      (fresh : e.permit (key p s) i) (present : i ∈ s.grants) :
      Step p e s (.consume i) (bookRun s (some i))
  | fence (live : e.live (key p s)) (reserved : s.phase = .reserved) :
      Step p e s .fence {s with phase := .issued}
  | stop (issued : s.phase = .issued) (zero : e.finishedWithoutEffect (key p s)) :
      Step p e s .stop {s with phase := .ended}
  | lose (issued : s.phase = .issued) :
      Step p e s .lose {s with phase := .uncertain}
  | move (v d : Nat) (b : Bool) (a : Artifact) (src : s.phase = .issued ∨ s.phase = .uncertain)
      (newer : s.version < v) (allowed : edge p s d b) (signed : e.transition (key p s) v d b a) :
      Step p e s (.move v d b a) (advance p s v d b a)
  | approve (r : Receipt) (verified : e.signed r) (before : s.phase = .terminal)
      (matched : (sign p s r).phase = .accepted) :
      Step p e s (.approve r) (sign p s r)

def cost : Event → Nat
  | .acquire | .consume _ | .move .. | .approve _ => 1
  | _ => 0

variable {p : Plan} {e : Evidence} {s t : State} {a : Event}

theorem unknownFence (h : Step p e s a t) (q : s.phase = .uncertain) :
    t = s ∨ (s.visit < t.visit ∧ s.version < t.version) := by
  cases h <;> simp_all [advance]

theorem resumedNeedsCase (h : Step p e s a t) (q : s.phase = .ended)
    (spent : s.resumed = true) (new : s.generation < t.generation) :
    ∃ id, a = .consume id ∧ e.permit (key p s) id ∧ id ∈ s.grants := by
  cases h <;> simp_all [bookRun, advance]

theorem spendOnce {i : Nat} (h : Step p e s (.consume i) t) (u : s.grants.Nodup) :
    i ∉ t.grants := by
  cases h
  exact u.not_mem_erase

theorem monotone (h : Step p e s a t) :
    t.grants ⊆ s.grants ∧ (s.grants.Nodup → t.grants.Nodup) := by
  cases h
  case consume i =>
    exact ⟨List.erase_subset, List.Nodup.erase _⟩
  case approve => unfold sign; split <;> simp
  all_goals simp [bookRun, advance]

theorem paid (h : Step p e s a t) : fuel p t + cost a ≤ fuel p s := by
  cases h with
  | acquire _ ready credit =>
    have diff : s.phase ≠ .accepted := by rcases ready with r|⟨r,_⟩ <;> simp [r]
    simp [fuel, cost, bookRun, rank, diff]
    omega
  | consume i _ ended _ present =>
    have nz : 0 < s.grants.length := List.length_pos_of_mem present
    simp [fuel, cost, bookRun, rank, ended, List.length_erase_of_mem present]
    omega
  | move v d b x src _ legal =>
    have hlt := decreases p s v d b x legal
    have ge := Nat.mul_le_mul_right (p.cap+1) (show rank p (advance p s v d b x)+1 ≤ rank p s from hlt)
    rw [Nat.add_mul, Nat.one_mul] at ge
    have neq : s.phase ≠ .accepted := by rcases src with r|r <;> simp [r]
    unfold fuel
    rw [if_neg neq]
    rw [show (advance p s v d b x).automatic = p.cap from rfl,
      show (advance p s v d b x).grants = s.grants from rfl]
    simp only [cost]
    split <;> omega
  | approve r _ before matched =>
    have match' := (acceptance_iff p s r (by simp [before])).mp matched
    simp [fuel, cost, sign, rank, match', before]
  | observe | restart => simp [cost]
  | fence _ h | stop h _ | lose h => simp [fuel, cost, rank, h]

inductive Trace (p : Plan) (e : Evidence) : State → List Event → State → Prop
  | nil (s : State) : Trace p e s [] s
  | cons {s t u : State} {a : Event} {xs : List Event} :
      Step p e s a t → Trace p e t xs u → Trace p e s (a :: xs) u

theorem budget {xs : List Event} (h : Trace p e s xs t) :
    fuel p t + (xs.map cost).sum ≤ fuel p s := by
  induction h with
  | nil => simp
  | cons step _ ih => have := paid step; simp; omega

theorem cannotReplenish {xs : List Event} (h : Trace p e s xs t) :
    t.grants ⊆ s.grants := by
  induction h with
  | nil => exact fun _ h => h
  | cons step _ ih => exact List.Subset.trans ih (monotone step).1

theorem cannotReuse {xs : List Event} {u w : State} {i : Nat}
    (x : Step p e s (.consume i) t) (after : Trace p e t xs u)
    (y : Step p e u (.consume i) w) (uniq : s.grants.Nodup) : False := by
  cases y with
  | consume _ _ _ _ again => exact spendOnce x uniq (cannotReplenish after again)

theorem observationLoop (p : Plan) (e : Evidence) (s : State) (n : Nat) :
    Trace p e s (List.replicate n .observe) s := by
  induction n with
  | zero => exact Trace.nil _
  | succ n ih => rw [List.replicate_succ]; exact .cons .observe ih

-- A service window is a finite trace. A qualifying window contains a
-- paid scheduling action, an authoritative move, or verified acceptance.
-- Explicitly allow periods with no service. Blockage is an independently
-- collected external fact, never deduced from the absence of a transition.
def service : Event → Prop
  | .acquire | .consume _ | .move .. | .approve _ => True
  | _ => False

theorem service_cost (xs : List Event) (w : ∃ a ∈ xs, service a) :
    0 < (xs.map cost).sum := by
  induction xs with
  | nil => simp at w
  | cons a xs ih =>
    simp only [List.map_cons, List.sum_cons]
    obtain ⟨b,mem,h⟩ := w
    rcases List.mem_cons.mp mem with rfl | tail
    · cases b <;> simp [service, cost] at * <;> omega
    · have := ih ⟨b,tail,h⟩
      omega

theorem serviceBound (p : Plan) (e : Evidence) (run : Nat → State)
    (batch : Nat → List Event) (block : Nat → Prop)
    (law : ∀ i, Trace p e (run i) (batch i) (run (i+1)))
    (capacity : ∀ i, (run i).phase ≠ .accepted → ¬block i → ∃ a ∈ batch i, service a) :
    ∃ i ≤ fuel p (run 0), (run i).phase = .accepted ∨ block i := by
  apply Classical.byContradiction
  intro absent
  have bound (n : Nat) (le : n ≤ fuel p (run 0) + 1) :
      fuel p (run n) + n ≤ fuel p (run 0) := by
    induction n with
    | zero => simp
    | succ n ih =>
      have unmoved : ¬((run n).phase = .accepted ∨ block n) :=
        fun h => absent ⟨n,by omega,h⟩
      have useful := service_cost _ (capacity n (fun h => unmoved (.inl h)) (fun h => unmoved (.inr h)))
      have first := ih (by omega)
      have last := budget (law n)
      omega
  have := bound _ (Nat.le_refl _)
  omega

-- Positive, finite execution with one return, a crash after a fence and
-- an independently established original commit. The old and new artifact
-- bytes are identical. A signature for the older issuance cannot pass.
private def examplePlan : Plan := ⟨⟨1, 2, 3, 4⟩, ⟨5, 6, 7⟩, 2, 1, 8, 9⟩
private def output (n : Nat) : Artifact := ⟨n, 10+n, 42⟩
private def r0 := start examplePlan 1 []
private def r1 := advance examplePlan (bookRun r0 none) 1 1 false (output 1)
private def r2 := advance examplePlan (bookRun r1 none) 2 2 true (output 2)
private def r3 := advance examplePlan (bookRun r2 none) 3 0 false (output 3)
private def receipt : Receipt := ⟨key examplePlan r3, output 3, 9⟩

private def demo : Evidence where
  live k := k.plan = examplePlan ∧ k.visit < 3 ∧ k.generation ≤ 1
  finishedWithoutEffect _ := False
  permit _ _ := False
  transition k v d b a :=
    k.visit + 1 = v ∧ k.generation = 1 ∧ a = output v ∧
    ((v = 1 ∧ d = 1 ∧ b = false) ∨ (v = 2 ∧ d = 2 ∧ b = true) ∨
      (v = 3 ∧ d = 0 ∧ b = false))
  signed r := r = receipt

theorem reworkTrace : Trace examplePlan demo r0
    [.acquire, .fence, .move 1 1 false (output 1),
     .acquire, .fence, .move 2 2 true (output 2),
     .acquire, .fence, .restart, .lose, .move 3 0 false (output 3), .approve receipt]
    (sign examplePlan r3 receipt) := by
  repeat
    first
    | exact .nil _
    | refine .cons (.acquire ?_ ?_ ?_) ?_
    | refine .cons (.fence ?_ ?_) ?_
    | refine .cons .restart ?_
    | refine .cons (.lose ?_) ?_
    | refine .cons (.move _ _ _ _ ?_ ?_ ?_ ?_) ?_
    | refine .cons (.approve _ ?_ ?_ ?_) ?_
    | decide
    | (dsimp [demo, edge]; decide)

theorem reworkResult :
    (sign examplePlan r3 receipt).phase = .accepted ∧
    (sign examplePlan r3 {receipt with artifact := output 1}).phase = .terminal ∧
    r3.returns = 0 ∧ (output 1).digest = (output 3).digest := by decide

end WorkflowProgress
