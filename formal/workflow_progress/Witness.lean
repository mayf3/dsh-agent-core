import Std

/-
Abstract object identities stand for private closure references, *not* wire
fields. Protected origin, request and recipient values are canonical atoms.
The full key denotes a witness; a concrete digest encoding must be separately
matched against known inputs. No injectivity of a hash is proved here.
-/
namespace Witness

structure Origin where
  source : Nat
  correlation : Nat
  deriving DecidableEq
structure Packet where
  request : Nat
  recipient : Nat
  session : Nat
  message : Nat
  sidecar : Origin
  deriving DecidableEq
structure Grant where
  scope : Nat
  requestRef : Nat
  controlRef : Nat
  body : Packet
  deriving DecidableEq
structure Frozen where
  optsRef : Nat
  body : Packet
  deriving DecidableEq
structure Tag where
  owner : Nat
  session : Nat
  request : Nat
  turn : Nat
  message : Nat
  sidecar : Origin
  deriving DecidableEq
structure Write where
  prompt : Packet
  witness : Option Tag

-- One lookup, local to this delivery, consumes the mark.
def take (book : Option Grant) (call : Grant) (opts : Nat) : Option Frozen × Option Grant :=
  if book = some call then (some ⟨opts,call.body⟩,none) else (none,none)

def tag (s : Packet) (turn : Nat) :=
  Tag.mk s.recipient s.session s.request turn s.message s.sidecar

-- A single frozen copy supplies the real prompt and minted pre-image.
def send (mark : Option Frozen) (args : Frozen) (turn : Nat) : Write :=
  if mark = some args then ⟨args.body,some (tag args.body turn)⟩
  else ⟨args.body,none⟩

def observe (book : Option Grant) (call : Grant) (opts : Nat) (args : Frozen) (turn : Nat) : Write :=
  send (take book call opts).1 args turn

theorem exactOrigin {book : Option Grant} {call : Grant} {opts turn : Nat} {args : Frozen} {t : Tag}
    (ok : (observe book call opts args turn).witness = some t) :
    book = some call ∧ opts = args.optsRef ∧ call.body = args.body ∧
    t = tag (observe book call opts args turn).prompt turn := by
  unfold observe send take at *
  split at ok
  · rename_i present
    simp only [present,if_true] at *
    split at ok
    · rename_i equal
      simp at equal
      simp at ok
      subst args
      simp
      exact ok.symm
    · contradiction
  · simp at ok

theorem copiedOrigin (a b : Grant) (i t : Nat) (opts : Frozen) (ne : a ≠ b) :
    (observe (some a) b i opts t).witness = none := by
  simp [observe,take,send,ne]

theorem replay (a : Grant) (i t : Nat) (opts : Frozen) :
    (observe (take (some a) a i).2 a i opts t).witness = none := by
  simp [observe,take,send]

theorem bound (a : Grant) (i t : Nat) :
    (observe (some a) a i ⟨i,a.body⟩ t).witness = some (tag a.body t) := by
  simp [observe,take,send]

theorem wrongMessage (a : Grant) (i t body : Nat) (ne : body ≠ a.body.message) :
    (observe (some a) a i ⟨i,a.body⟩ t).witness ≠
      some (tag {a.body with message := body} t) := by
  rw [bound]
  simp [tag,Ne.symm ne]

def p : Packet := ⟨1,2,3,4,⟨5,6⟩⟩
def grant : Grant := ⟨10,11,12,p⟩
def opts : Frozen := ⟨13,p⟩
example : (observe (some grant) grant 13 opts 14).witness = some (tag p 14) := by decide
example : (observe none grant 13 opts 14).witness = none := by decide
example : (observe (some grant) {grant with scope := 99} 13 opts 14).witness = none := by decide
example : (observe (some grant) {grant with requestRef := 99} 13 opts 14).witness = none := by decide
example : (observe (some grant) {grant with controlRef := 99} 13 opts 14).witness = none := by decide
example : (observe (some grant) grant 99 opts 14).witness = none := by decide
example : (observe (some grant) grant 13 ⟨13,{p with sidecar := ⟨5,0⟩}⟩ 14).witness = none := by decide
example : (observe (some grant) grant 13 ⟨13,{p with recipient := 7}⟩ 14).witness = none := by decide
example : (observe (take (some grant) grant 13).2 grant 13 opts 14).witness = none := by decide

example : (observe (some grant) grant 13 ⟨13,{p with message := 99}⟩ 14).witness = none := by decide
example : (observe (some grant) grant 13 opts 14).witness ≠ some (tag {p with message := 99} 14) := by decide
end Witness
