/- Single-key responsibility handoff, research model. Durable flags survive restart;
   permit and observed ACK are volatile. Atomic writes and authentic evidence are
   premises of the model. No mechanism manufactures a new key or retries a fenced send. -/
namespace Responsibility

structure Attempt where
  instanceId : Nat
  visit : Nat
  dispatchIntent : Nat
  ownerPrincipal : Nat
  attempt : Nat
  generation : Nat
  deriving DecidableEq

structure Key extends Attempt where
  recipient : Nat
  payload : Nat
  deriving DecidableEq

/-- CTR-PPR-003 fixes requestId = attemptId. -/
def Key.requestId (k : Key) := k.attempt

structure State where
  wal : Bool := false
  review : Bool := false
  permit : Bool := false
  sends : Nat := 0
  custody : Bool := false
  commits : Nat := 0
  ack : Bool := false
  qualified : Bool := false
  handed : Bool := false
  originalEvidence : Bool := false
  closed : Bool := false
  deriving DecidableEq, Repr

/-- CTR-PPR-004 inputs are independently checked service facts for the same key.
    This model consumes the verdicts; their authority and authenticity are external. -/
structure HandoffFacts where
  legalRecipient : Bool
  sameIntentReadback : Bool
  exactAdmission : Bool
  nextConsumer : Bool
  replyVerified : Bool
  durableRetrigger : Bool
  deriving DecidableEq, Repr

def HandoffFacts.Valid (f : HandoffFacts) : Prop :=
  f.legalRecipient ∧ f.sameIntentReadback ∧ f.exactAdmission ∧ f.nextConsumer ∧ f.replyVerified ∧ f.durableRetrigger

def validExample : HandoffFacts := ⟨true,true,true,true,true,true⟩

inductive Event where
  | writeWAL | failBeforeWAL | send | receive | deliverACK | loseACK | restart
  | verifyHandoff (facts : HandoffFacts)
  | invalidate | handoff | attestOriginal | closeOriginal
  deriving DecidableEq, Repr

/-- The environment supplies same-key message delivery, authentic ACK readback
    and a separately verified original-acceptance witness when those events occur. -/
inductive Move : State → Event → State → Prop where
  | write (s) (w : s.wal = false) (r : s.review = false) :
    Move s .writeWAL {s with wal := true, permit := true}
  | failBefore (s) (w : s.wal = false) :
    Move s .failBeforeWAL {s with review := true}
  | send (s) (w : s.wal = true) (p : s.permit = true) :
    Move s .send {s with sends := s.sends+1, permit := false}
  | receive (s) (sent : s.sends = 1) (fresh : s.custody = false) :
    Move s .receive {s with commits := s.commits+1, custody := true}
  | duplicate (s) (present : s.custody = true) : Move s .receive s
  | deliverACK (s) (present : s.custody = true) : Move s .deliverACK {s with ack := true}
  | loseACK (s) : Move s .loseACK {s with ack := false}
  | restart (s) : Move s .restart {s with ack := false, permit := false}
  | verify (s) (facts : HandoffFacts) (auth : facts.Valid) (present : s.custody = true) :
    Move s (.verifyHandoff facts) {s with qualified := true}
  | invalidate (s) (pending : s.handed = false) : Move s .invalidate {s with qualified := false}
  | handoff (s) (seen : s.ack = true) (qualified : s.qualified = true) : Move s .handoff {s with handed := true}
  | attest (s) (present : s.custody = true) : Move s .attestOriginal {s with originalEvidence := true}
  | close (s) (owned : s.handed = true) (evidence : s.originalEvidence = true) :
    Move s .closeOriginal {s with closed := true}

def Step (key receivedKey : Key) (s : State) (event : Event) (t : State) : Prop :=
  receivedKey = key ∧ Move s event t

inductive Reach (k : Key) : State → Prop where
  | initial : Reach k {}
  | next {s t e input} : Reach k s → Step k input s e t → Reach k t

structure Safe (s : State) : Prop where
  sendBound : s.sends ≤ 1
  afterWAL : s.wal = false → s.sends = 0
  freshPermit : s.permit = true → s.sends = 0
  commitBound : s.commits ≤ 1
  noCommit : s.custody = false → s.commits = 0
  hasCommit : s.custody = true → s.commits = 1
  receivedSend : s.custody = true → s.sends = 1
  ackSound : s.ack = true → s.custody = true
  transferSound : s.handed = true → s.custody = true
  transferQualified : s.handed = true → s.qualified = true
  closureSound : s.closed = true → s.originalEvidence = true

theorem preserved {s t e} (inv : Safe s) (h : Move s e t) : Safe t := by
  rcases inv with ⟨a,b,c,d,f,g,i,j,l,q,m⟩
  cases h <;> constructor <;> simp_all <;> omega

theorem reachableSafe {k s} (h : Reach k s) : Safe s := by
  induction h with
  | initial => constructor <;> decide
  | next _ step ih => exact preserved ih step.2

/-- Until original closure either the sender retains its obligation or the
    durable consumer owns the unfinished work. The intervals may overlap. -/
theorem responsibilityCovered {k s} (h : Reach k s) (openAC : s.closed = false) :
    s.handed = false ∨ (s.custody = true ∧ s.closed = false) := by
  cases hOwn : s.handed with
  | false => exact Or.inl rfl
  | true => exact Or.inr ⟨(reachableSafe h).transferSound hOwn, openAC⟩

theorem foreignKeyRefused {k input s e t} (h : input ≠ k) : ¬Step k input s e t :=
  fun step => h step.1

theorem noRepeatSend {k s t} (h : Reach k s) (sent : s.sends = 1) :
    ¬Move s .send t := by
  intro step
  cases step with
  | send _ p => have zero := (reachableSafe h).freshPermit p; omega

theorem lostAckRestart {s t u} (h : Move s .loseACK t) (h' : Move t .restart u) :
    u.custody = s.custody ∧ u.commits = s.commits ∧ u.wal = s.wal ∧
    u.handed = s.handed ∧ u.closed = s.closed ∧ u.ack = false ∧
    (∀ v, ¬ Move u .send v) := by
  cases h; cases h'
  refine ⟨rfl,rfl,rfl,rfl,rfl,rfl,?_⟩
  intro v h
  cases h <;> contradiction

theorem noPrematureClose {s t} (h : s.originalEvidence = false) : ¬Move s .closeOriginal t := by
  intro step
  cases step <;> simp_all

/-- Executes a specific finite schedule on one immutable envelope key. -/
inductive Run (k : Key) : State → List Event → State → Prop where
  | nil (s) : Run k s [] s
  | cons {s t u e es} : Step k k s e t → Run k t es u → Run k s (e :: es) u

/-- Conditional progress. After the original send, if its message is delivered
    (or replayed at the inbox), its authentic same-key ACK subsequently arrives
    and all six independent service predicates qualify handoff, this schedule transfers responsibility.
    No loss or restart may intervene in this final ACK-to-handoff window. -/
theorem deliverThenHandoff (k : Key) (s : State) (issued : s.sends = 1)
    (f : HandoffFacts) (verified : f.Valid) :
    ∃ t, Run k s [.receive, .deliverACK, .verifyHandoff f, .handoff] t ∧ t.handed = true ∧
         t.custody = true ∧ t.closed = s.closed ∧ t.sends = 1 := by
  cases present : s.custody with
  | false =>
    exact ⟨_, .cons ⟨rfl,.receive s issued present⟩ (.cons ⟨rfl,.deliverACK _ rfl⟩
      (.cons ⟨rfl,.verify _ f verified rfl⟩ (.cons ⟨rfl,.handoff _ rfl rfl⟩ (.nil _)))),
      rfl,rfl,rfl,issued⟩
  | true =>
    exact ⟨_, .cons ⟨rfl,.duplicate s present⟩ (.cons ⟨rfl,.deliverACK _ present⟩
      (.cons ⟨rfl,.verify _ f verified present⟩ (.cons ⟨rfl,.handoff _ rfl rfl⟩ (.nil _)))),
      rfl,present,rfl,issued⟩

theorem ackAloneInsufficient (k : Key) :
    ∃ s, Run k {} [.writeWAL,.send,.receive,.deliverACK] s ∧ s.ack = true ∧
      s.handed = false ∧ (∀ t, ¬Move s .handoff t) := by
  refine ⟨_, .cons ⟨rfl,.write _ rfl rfl⟩ (.cons ⟨rfl,.send _ rfl rfl⟩
    (.cons ⟨rfl,.receive _ rfl rfl⟩ (.cons ⟨rfl,.deliverACK _ rfl⟩ (.nil _)))),rfl,rfl,?_⟩
  intro t h; cases h <;> contradiction

/-- A lost ACK can be recovered through authenticated durable readback; the
    send action is absent throughout. Original AC still needs its own witness. -/
theorem positiveTrace (k : Key) :
    ∃ t, Run k {} [.writeWAL,.send,.receive,.deliverACK,.loseACK,.restart,.receive,
      .deliverACK,.verifyHandoff validExample,.handoff] t ∧ t.handed = true ∧ t.closed = false ∧
      t.commits = 1 ∧ t.sends = 1 ∧ ∃ u, Run k t [.attestOriginal,.closeOriginal] u ∧ u.closed = true := by
  exact ⟨_, .cons ⟨rfl,.write _ rfl rfl⟩ (.cons ⟨rfl,.send _ rfl rfl⟩
    (.cons ⟨rfl,.receive _ rfl rfl⟩ (.cons ⟨rfl,.deliverACK _ rfl⟩
    (.cons ⟨rfl,.loseACK _⟩ (.cons ⟨rfl,.restart _⟩ (.cons ⟨rfl,.duplicate _ rfl⟩
    (.cons ⟨rfl,.deliverACK _ rfl⟩ (.cons ⟨rfl,.verify _ validExample ⟨rfl,rfl,rfl,rfl,rfl,rfl⟩ rfl⟩
    (.cons ⟨rfl,.handoff _ rfl rfl⟩ (.nil _)))))))))),
    rfl,rfl,rfl,rfl,_,.cons ⟨rfl,.attest _ rfl⟩ (.cons ⟨rfl,.close _ rfl rfl⟩ (.nil _)),rfl⟩

theorem beforeFailure (k : Key) :
    ∃ t, Run k {} [.failBeforeWAL] t ∧ t.wal = false ∧ t.sends = 0 ∧
      t.handed = false ∧ (∀ u, ¬Move t .send u) := by
  refine ⟨_,.cons ⟨rfl,.failBefore _ rfl⟩ (.nil _), rfl,rfl,rfl,?_⟩
  intro u h; cases h <;> contradiction

theorem afterFenceBeforeSend (k : Key) :
    ∃ t, Run k {} [.writeWAL,.restart] t ∧ t.wal = true ∧ t.sends = 0 ∧
      t.handed = false ∧ (∀ u, ¬Move t .send u) := by
  refine ⟨_,.cons ⟨rfl,.write _ rfl rfl⟩ (.cons ⟨rfl,.restart _⟩ (.nil _)),rfl,rfl,rfl,?_⟩
  intro u h; cases h <;> contradiction

/-- Weak fairness for a single transition. Its environment (durable readback peer
    or sender) must offer the event if it stays enabled throughout a suffix. -/
def Fair (states : Nat → State) (events : Nat → Event) (e : Event) :=
  ∀ n, (∀ m, n ≤ m → ∃ t, Move (states m) e t) → ∃ j, n ≤ j ∧ events j = e

theorem persists {states : Nat → State} {P : State → Prop} {n : Nat} (start : P (states n))
    (next : ∀ m, n ≤ m → P (states m) → P (states (m+1))) :
    ∀ m, n ≤ m → P (states m) := by
  intro m le
  induction le with
  | refl => exact start
  | step le ih => exact next _ le ih

/-- A stable suffix with a durable inbox record and qualified handoff transfers responsibility
    eventually on EVERY such trace if exact-key readback and local handoff are
    weakly fair. A permanent outage or perpetual ACK loss or repeated eligibility revocation violates the premises. -/
theorem eventuallyHandoff {k : Key} {s : Nat → State} {e : Nat → Event}
    (steps : ∀ i, Step k k (s i) (e i) (s (i+1))) (n : Nat) (owned : (s n).custody = true)
    (stable : ∀ j, n ≤ j → e j ≠ .loseACK ∧ e j ≠ .restart ∧ e j ≠ .invalidate)
    (qualified : (s n).qualified = true) (readback : Fair s e .deliverACK) (localWrite : Fair s e .handoff) :
    ∃ j, n ≤ j ∧ (s j).handed = true := by
  have durable : ∀ m, n ≤ m → (s m).custody = true := by
    apply persists (P := fun st => st.custody = true) owned
    intro m _ h
    have move := (steps m).2
    generalize s m = a, s (m+1) = b, e m = ev at move h ⊢
    cases move <;> simp_all
  obtain ⟨i, hi, observe⟩ := readback n (fun m hm => ⟨_, .deliverACK _ (durable m hm)⟩)
  have ackAt : (s (i+1)).ack = true := by
    have mv := (steps i).2
    rw [observe] at mv
    generalize s (i+1) = t at mv ⊢
    cases mv <;> rfl
  have reliable : ∀ m, i+1 ≤ m → (s m).ack = true := by
    apply persists (P := fun st => st.ack = true) ackAt
    intro m hm h
    have quiet := stable m (by omega)
    have mv := (steps m).2
    generalize s m = a, s (m+1) = b, e m = ev at mv h quiet ⊢
    cases mv <;> simp_all
  have eligible : ∀ m, n ≤ m → (s m).qualified = true := by
    apply persists (P := fun st => st.qualified = true) qualified
    intro m hm h
    have quiet := stable m hm
    have mv := (steps m).2
    generalize s m = a, s (m+1) = b, e m = ev at mv h quiet ⊢
    cases mv <;> simp_all
  obtain ⟨j,hj,transfer⟩ := localWrite (i+1)
    (fun m hm => ⟨_,.handoff _ (reliable m hm) (eligible m (by omega))⟩)
  refine ⟨j+1, by omega, ?_⟩
  have mv := (steps j).2
  rw [transfer] at mv
  generalize s (j+1) = t at mv ⊢
  cases mv <;> rfl

/-- Negative controls apply deliberately broken rules to reachable states. -/
theorem forgedClosureViolatesSafety (k : Key) :
    ∃ s, Reach k s ∧ s.originalEvidence = false ∧ ¬Safe {s with closed := true} := by
  refine ⟨{}, .initial, rfl, ?_⟩
  intro safe
  have impossible := safe.closureSound rfl
  contradiction

theorem replayViolatesSafety (k : Key) :
    ∃ s, Reach k s ∧ s.wal = true ∧ ¬Safe {s with sends := s.sends+1} := by
  refine ⟨_, .next (.next .initial ⟨rfl,.write _ rfl rfl⟩) ⟨rfl,.send _ rfl rfl⟩,rfl,?_⟩
  intro safe
  have impossible : 2 ≤ 1 := safe.sendBound
  omega

/-- Pointwise extension: arbitrary, possibly interleaved exact keys. A per-key
    durable transaction updates only one key. Shared resource failures, capacity,
    cross-key aliasing and external transactions remain outside this assumption. -/
def boundKey (binding : Attempt → Nat × Nat) (a : Attempt) : Key := ⟨a, (binding a).1, (binding a).2⟩

def put (db : Attempt → State) (atKey : Attempt) (next : State) : Attempt → State :=
  fun k => if k = atKey then next else db k

inductive Global (binding : Attempt → Nat × Nat) : (Attempt → State) → Prop where
  | empty : Global binding (fun _ => {})
  | update {db k input e next} : Global binding db → Step (boundKey binding k) input (db k) e next →
    Global binding (put db k next)

theorem otherKeyUnchanged (db : Attempt → State) (k other : Attempt) (s : State) (h : other ≠ k) :
    put db k s other = db other := by simp [put,h]

theorem everyKeySafe {binding db} (g : Global binding db) (k : Attempt) : Safe (db k) := by
  suffices allKeys : ∀ x, Reach (boundKey binding x) (db x) from reachableSafe (allKeys k)
  induction g with
  | empty => exact fun _ => .initial
  | @update db x input e next _ step ih =>
    intro y
    by_cases eq : y = x
    · subst y
      simpa [put] using Reach.next (ih x) step
    · simpa [put,eq] using ih y

/-- Revocation before the transfer blocks consumption of an earlier qualification. -/
theorem revokedBlocksHandoff {s t} (revoked : Move s .invalidate t) :
    t.handed = false ∧ t.qualified = false ∧ ∀ u, ¬Move t .handoff u := by
  cases revoked with
  | invalidate pending =>
    refine ⟨pending,rfl,?_⟩
    intro u h; cases h <;> contradiction

/-- Concrete endpoints reduce from the same record updates used by the legal
    steps. 'receive' means committed inbox custody; message arrival alone stutters. -/
def fenceImage : State := { ({} : State) with wal := true, permit := true }
def sentImage : State := {fenceImage with sends := fenceImage.sends+1, permit := false}
def inboxImage : State := {sentImage with commits := sentImage.commits+1, custody := true}
def restartImage (s : State) : State := {s with ack := false, permit := false}

theorem beforeCommitWitness (k : Key) :
    Run k {} [.writeWAL,.send,.restart] (restartImage sentImage) :=
  .cons ⟨rfl,.write _ rfl rfl⟩ (.cons ⟨rfl,.send _ rfl rfl⟩ (.cons ⟨rfl,.restart _⟩ (.nil _)))

theorem afterCommitWitness (k : Key) :
    Run k {} [.writeWAL,.send,.receive,.restart] (restartImage inboxImage) :=
  .cons ⟨rfl,.write _ rfl rfl⟩ (.cons ⟨rfl,.send _ rfl rfl⟩
    (.cons ⟨rfl,.receive _ rfl rfl⟩ (.cons ⟨rfl,.restart _⟩ (.nil _))))

def vector (s : State) : String :=
  "[" ++ toString s.wal ++ "," ++ toString s.sends ++ "," ++
  toString s.commits ++ "," ++ toString s.ack ++ "]"

#eval IO.println ("VECTOR before-commit " ++ vector (restartImage sentImage))
#eval IO.println ("VECTOR after-commit " ++ vector (restartImage inboxImage))

end Responsibility
#print axioms Responsibility.preserved
#print axioms Responsibility.reachableSafe
#print axioms Responsibility.responsibilityCovered
#print axioms Responsibility.foreignKeyRefused
#print axioms Responsibility.noRepeatSend
#print axioms Responsibility.lostAckRestart
#print axioms Responsibility.noPrematureClose
#print axioms Responsibility.deliverThenHandoff
#print axioms Responsibility.positiveTrace
#print axioms Responsibility.beforeFailure
#print axioms Responsibility.afterFenceBeforeSend
#print axioms Responsibility.persists
#print axioms Responsibility.eventuallyHandoff
#print axioms Responsibility.forgedClosureViolatesSafety
#print axioms Responsibility.replayViolatesSafety
#print axioms Responsibility.otherKeyUnchanged
#print axioms Responsibility.everyKeySafe
#print axioms Responsibility.ackAloneInsufficient
#print axioms Responsibility.revokedBlocksHandoff
#print axioms Responsibility.beforeCommitWitness
#print axioms Responsibility.afterCommitWitness
