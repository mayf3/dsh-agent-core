import Std

/-! Exact unknown-execution slice. Environment evidence is accepted only through
the explicitly trusted constructors/flags documented in README. These flags
represent existing correlation / owned-child callback contracts, not conclusions
about cleanup or settlement. -/
namespace Recovery

inductive Termination where
  | absent | terminalIdle | startedIdle | queuedRemoval | childExit
  | cancellationAck | restartQuiescence
  deriving DecidableEq, Repr, Inhabited

inductive ReapPhase where
  | none | claimed | committed | exitObserved | settled | blocked | canceled
  deriving DecidableEq, Repr, Inhabited

inductive Cleanup where
  | none | blocked | succeeded
  deriving DecidableEq, Repr, Inhabited

inductive Outcome where
  | completed | failed | terminatedWithoutOutcome
  deriving DecidableEq, Repr, Inhabited

inductive Terminal where
  | completed | failed
  deriving DecidableEq, Repr, Inhabited

def terminalOutcome : Terminal → Outcome
  | .completed => .completed
  | .failed => .failed

structure Result where
  outcome : Outcome
  output : Nat
  deriving DecidableEq, Repr

structure State where
  result : Option Result := none
  termination : Termination := .absent
  exitObserved : Bool := false
  reap : ReapPhase := .none
  cleanup : Cleanup := .none
  blocked : Bool := false
  fence : Bool := true
  localFence : Bool := true
  matcher : Bool := true
  committed : Bool := false
  parsed : Option Terminal := none
  output : Nat := 0
  wins : Nat := 0
  deriving DecidableEq, Repr

def initial : State := {}
def restartLost : State := { matcher := false, blocked := true }

def isSettled (s : State) : Bool := s.result.isSome

def requiresRealExit (s : State) : Bool :=
  s.termination == .childExit ||
  s.reap == .committed || s.reap == .exitObserved || s.reap == .settled

def hasTerminationProof (s : State) : Bool :=
  isSettled s && s.termination != .absent &&
  (!requiresRealExit s || s.exitObserved)

def canClear (s : State) : Bool :=
  hasTerminationProof s &&
  (!(requiresRealExit s || s.blocked) || s.cleanup == .succeeded)

/-- Only this transition changes an active durable fence to cleared. -/
def clearFence (s : State) : State :=
  if s.fence && canClear s then { s with fence := false, blocked := false }
  else s

/-- Durable false preserves the local fence; an already-cleared durable fence
may remove a stale local fence without another settlement. -/
def releaseFence (s : State) : State :=
  let t := clearFence s
  if t.fence then t else { t with localFence := false }

/-- Winning settlement captures the output, never rewrites an existing result. -/
def settleOnce (s : State) (outcome : Outcome) (term : Termination) : State :=
  if isSettled s then s else
    { s with
      result := some ⟨outcome, s.output⟩
      termination := term
      wins := s.wins + 1
      blocked := false
      reap := if s.reap == .committed || s.reap == .exitObserved then .settled else s.reap }

/-- Claims are unique in the scoped mounted-process slice. -/
def claim (s : State) : State :=
  if !isSettled s && s.reap == .none then { s with reap := .claimed } else s

/-- eligible represents the actual READY / exact single matcher / exact fence /
owned generation checks. Successful commit is synchronous through flag install. -/
def commit (s : State) (eligible : Bool) : State :=
  if eligible && !isSettled s && s.reap == .claimed &&
      s.matcher && s.fence && s.localFence then
    { s with reap := .committed, committed := true }
  else s

/-- Exact parsed terminal and bounded output; final settlement is a separate
attempt. No event can change an already-settled result. -/
def terminal (s : State) (trusted : Bool) (outcome : Terminal) (output : Nat) : State :=
  if trusted && s.matcher && !isSettled s then
    { s with parsed := some outcome, output := output }
  else s

/-- trusted means the branch-specific exact idle correlation requirements have
already succeeded. REAP commitment defers *all* settlement to owned real exit. -/
def idle (s : State) (trusted : Bool) : State :=
  if trusted && s.matcher && !isSettled s && !s.committed then
    let t := match s.parsed with
      | some outcome => settleOnce s (terminalOutcome outcome) .terminalIdle
      | none => settleOnce s .terminatedWithoutOutcome .startedIdle
    releaseFence { t with matcher := false }
  else s

/-- The real owned-child callback supplies trusted=true. False is not evidence.
The record is only in the callback snapshot while its matcher remains present.
Registry success/failure is observed after settlement and before fence release. -/
def realExit (s : State) (trusted registrySuccess : Bool) : State :=
  if trusted && s.matcher && !isSettled s then
    let observed := { s with exitObserved := true, reap := if s.reap == .none then .none else .exitObserved }
    let outcome := s.parsed.map terminalOutcome |>.getD .terminatedWithoutOutcome
    let settled := settleOnce observed outcome .childExit
    let finished := { settled with matcher := false }
    if registrySuccess then
      releaseFence { finished with cleanup := .succeeded }
    else { finished with cleanup := .blocked, blocked := true }
  else s

structure OperatorFacts where
  validRequest : Bool
  uniqueMatch : Bool
  exactSnapshot : Bool
  liveOwnership : Bool
  deriving DecidableEq, Repr

/-- Request matching and snapshot identity include exact agent, generation and
handle; no async gap or external control input intervenes before cleanup. -/
def operatorRecover (s : State) (facts : OperatorFacts) : State :=
  if facts.validRequest && facts.uniqueMatch && facts.exactSnapshot &&
      !facts.liveOwnership && hasTerminationProof s then
    clearFence { s with cleanup := .succeeded }
  else s

inductive Event where
  | claim
  | commit (eligible : Bool)
  | terminal (trusted : Bool) (outcome : Terminal) (output : Nat)
  | idle (trusted : Bool)
  | realExit (trusted registrySuccess : Bool)
  | operator (facts : OperatorFacts)
  | clear
  | release
  deriving Repr

def step (s : State) : Event → State
  | .claim => claim s
  | .commit eligible => commit s eligible
  | .terminal trusted outcome output => terminal s trusted outcome output
  | .idle trusted => idle s trusted
  | .realExit trusted registry => realExit s trusted registry
  | .operator facts => operatorRecover s facts
  | .clear => clearFence s
  | .release => releaseFence s

inductive Reachable : State → Prop where
  | initial : Reachable initial
  | restartLost : Reachable restartLost
  | next {s : State} (before : Reachable s) (event : Event) :
      Reachable (step s event)

def run (s : State) (events : List Event) : State := events.foldl step s

end Recovery
