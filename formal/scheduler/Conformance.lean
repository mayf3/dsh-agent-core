import Admission

/- Executable finite observations from the definitions used by the proofs.
This is not an exhaustive semantic equivalence proof for JavaScript. -/
namespace SchedulerConformance
open SchedulerAdmission

def histories (alphabet : List Nat) : Nat → List (List Nat)
  | 0 => [[]]
  | n + 1 => alphabet.flatMap fun j => (histories alphabet n).map (j :: ·)

def historyOf (xs : List Nat) : History := xs.foldl History.snoc .empty

def vector (n : Nat) (xs : List Nat) : String := Id.run do
  let population := List.range n
  let h := historyOf xs
  let order := population.mergeSort fun a b => decide (NoLater h a b)
  let keys := population.map (latest h)
  let ranks := population.map (waitingRank population h)
  let first := match oldest h population with | none => "null" | some j => toString j
  return "{\"n\":" ++ toString n ++ ",\"history\":" ++ reprStr xs ++
    ",\"order\":" ++ reprStr order ++ ",\"keys\":" ++ reprStr keys ++
    ",\"ranks\":" ++ reprStr ranks ++ ",\"oldest\":" ++ first ++ "}"

def emitVectors : IO Unit := do
  for n in List.range 5 do
    -- n itself is an occurrence belonging to a removed/foreign definition.
    let alphabet := List.range (n + 1)
    for len in List.range 5 do
      for xs in histories alphabet len do
        IO.println (vector n xs)

end SchedulerConformance

def main : IO Unit := SchedulerConformance.emitVectors
