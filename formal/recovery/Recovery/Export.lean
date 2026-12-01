import Recovery.Frame
import Lean.Data.Json

open Lean
namespace Recovery

def termName : Termination → String
  | .absent => "absent"
  | .terminalIdle => "exact_terminal_then_idle"
  | .startedIdle => "exact_started_then_idle"
  | .queuedRemoval => "exact_queued_removal"
  | .childExit => "child_real_exit"
  | .cancellationAck => "cancellation_ack"
  | .restartQuiescence => "restart_quiescence_proven"

def phaseName : ReapPhase → String
  | .none => "none"
  | .claimed => "claimed"
  | .committed => "shutdown_committed"
  | .exitObserved => "exit_observed"
  | .settled => "settled"
  | .blocked => "blocked"
  | .canceled => "canceled_by_settlement"

def cleanupName : Cleanup → String
  | .none => "none"
  | .blocked => "blocked"
  | .succeeded => "succeeded"

def outcomeName : Outcome → String
  | .completed => "late_completed"
  | .failed => "late_failed"
  | .terminatedWithoutOutcome => "terminated_without_outcome"

def stateJson (s : State) : Json := Json.mkObj [
  ("settled", toJson (isSettled s)),
  ("outcome", toJson (s.result.map (fun r => outcomeName r.outcome))),
  ("finalOutput", toJson (s.result.map (·.output))),
  ("exitObserved", toJson s.exitObserved),
  ("fence", toJson s.fence),
  ("localFence", toJson s.localFence),
  ("matcher", toJson s.matcher),
  ("wins", toJson s.wins)]

def guardRows : List Json :=
  ([false, true] : List Bool).flatMap fun settled =>
  [Termination.absent, .terminalIdle, .startedIdle, .queuedRemoval,
    .childExit, .cancellationAck, .restartQuiescence].flatMap fun term =>
  [ReapPhase.none, .claimed, .committed, .exitObserved, .settled, .blocked, .canceled].flatMap fun phase =>
  [false, true].flatMap fun exited =>
  [false, true].flatMap fun blocked =>
  [Cleanup.none, .blocked, .succeeded].flatMap fun cleanup =>
  [false, true].map fun fence =>
  let s : State := {
    result := if settled then some ⟨.completed, 7⟩ else none
    termination := term, reap := phase, exitObserved := exited,
    blocked := blocked, cleanup := cleanup, fence := fence }
  Json.mkObj [
    ("settled", toJson settled), ("termination", toJson (termName term)),
    ("phase", toJson (phaseName phase)), ("exitObserved", toJson exited),
    ("blocked", toJson blocked), ("cleanup", toJson (cleanupName cleanup)),
    ("fence", toJson fence), ("proof", toJson (hasTerminationProof s)),
    ("changed", toJson (s.fence && canClear s)),
    ("afterFence", toJson (clearFence s).fence)]

def lifecycleRows : List Json :=
  ([0, 1, 2] : List Nat).flatMap fun terminalKind =>
  [false, true].flatMap fun committed =>
  [false, true].map fun registry =>
  let events := [Event.claim] ++ (if committed then [.commit true] else []) ++
    (match terminalKind with
      | 0 => []
      | 1 => [.terminal true .completed 7]
      | _ => [.terminal true .failed 7])
  let before := run initial (events ++ [.idle true])
  let after := realExit before true registry
  Json.mkObj [
    ("terminalKind", toJson terminalKind), ("committed", toJson committed),
    ("registry", toJson registry), ("before", stateJson before), ("after", stateJson after)]

end Recovery

def main : IO Unit := IO.println ((Json.mkObj [
  ("guardRows", toJson Recovery.guardRows),
  ("lifecycleRows", toJson Recovery.lifecycleRows)]).compress)
