import Std

/- Finite observation loss and the minimal extra premise for cold admission.
   A tag denotes an exact equality class of an already validated sidecar.
   No claims about physical storage or cryptographic injectivity. -/
namespace Projection
structure Key where
  owner : Nat
  request : Nat
  session : Nat
  epoch : Nat
  generation : Nat
  turn : Nat
  prompt : Nat
  deriving DecidableEq
structure Origin where
  source : Nat
  correlation : Nat
  deriving DecidableEq
inductive Wire | silent | other | interAgent (o : Origin) deriving DecidableEq
structure Read where
  key : Key
  state : Nat -- 1 pending, 2 settled, all else unknown
  receipt : Option Nat
  conflict : Bool
  deriving DecidableEq
structure Sent where
  view : Read
  wire : Wire
def legacy (s : Sent) := s.view

theorem indistinguishable (f : Read → Bool) (r : Read) (o : Origin) :
    f (legacy ⟨r,.interAgent o⟩) = false ∨ f (legacy ⟨r,.silent⟩) = true := by
  unfold legacy
  cases f r <;> simp

structure Bound where
  view : Read
  tag : Option Origin
def project (s : Sent) : Bound :=
  ⟨s.view, match s.wire with | .interAgent o => some o | _ => none⟩
def older (r : Read) : Bound := ⟨r,none⟩
def positive (k : Key) (o : Origin) (x : Bound) : Bool :=
  decide (x.view.key = k) && decide (x.tag = some o) &&
  (x.view.state == 1 || x.view.state == 2) &&
  ((x.view.receipt.getD 0) != 0) && !x.view.conflict
def accept (k : Key) (o : Origin) (a b : Bound) : Bool :=
  positive k o a && positive k o b && decide (a.view = b.view)

theorem recoveredOrigins (a b : Sent) (k : Key) (o : Origin)
    (h : accept k o (project a) (project b) = true) :
    a.wire = .interAgent o ∧ b.wire = .interAgent o ∧ a.view = b.view ∧
    a.view.key = k ∧ (a.view.state = 1 ∨ a.view.state = 2) ∧
    a.view.receipt.getD 0 ≠ 0 ∧ a.view.conflict = false := by
  cases a with
  | mk ra wa =>
    cases b with
    | mk rb wb =>
      cases wa <;> cases wb <;> simp [accept,positive,project,and_assoc] at h ⊢
      all_goals simp_all

theorem noBackfillLeft (k : Key) (o : Origin) (a : Read) (b : Bound) :
    accept k o (older a) b = false := by simp [accept,positive,older]

theorem noBackfillRight (k : Key) (o : Origin) (a : Bound) (b : Read) :
    accept k o a (older b) = false := by simp [accept,positive,older]

theorem preserveAdmission (k : Key) (o : Origin) (s m : Nat)
    (st : s = 1 ∨ s = 2) (v : m ≠ 0) :
    let q := project ⟨⟨k,s,some m,false⟩,.interAgent o⟩
    accept k o q q = true := by simp [project,accept,positive,st,v]

theorem reservationAlone (k : Key) (o : Origin) (s : Nat) (b : Bound) :
    accept k o (project ⟨⟨k,s,none,false⟩,.interAgent o⟩) b = false := by
  simp [project,accept,positive]

def k : Key := ⟨1,2,3,4,5,6,7⟩
def o : Origin := ⟨8,9⟩
def r : Read := ⟨k,1,some 10,false⟩
def ok := project ⟨r,.interAgent o⟩
example : accept k o ok ok = true := by decide
example : accept k o {ok with tag := none} ok = false := by decide
example : accept k o ok {ok with tag := none} = false := by decide
example : accept k o {ok with tag := some ⟨8,0⟩} ok = false := by decide
example : accept k o ok {ok with tag := some ⟨0,9⟩} = false := by decide
example : accept k o ok {ok with view := {r with receipt := some 11}} = false := by decide
example : accept k o ok {ok with view := {r with state := 2}} = false := by decide
example : accept k o ok {ok with view := {r with key := {k with turn := 0}}} = false := by decide
example : let x := {ok with view := {r with key := {k with owner := 0}}}; accept k o x x = false := by decide
example : let x := {ok with view := {r with conflict := true}}; accept k o x x = false := by decide
example : let x := {ok with view := {r with receipt := none}}; accept k o x x = false := by decide
example : let x := {ok with view := {r with state := 3}}; accept k o x x = false := by decide
example : let x := {ok with view := {r with state := 2}}; accept k o x x = true := by decide
end Projection
