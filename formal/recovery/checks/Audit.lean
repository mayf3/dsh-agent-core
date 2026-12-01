import Recovery.Export
import Lean

open Lean Elab Command

/-! Validation meta-program, not a proof-slice module. Inventory every compiled
slice declaration. Audit all safe declarations, including every theorem and
generated safe helper. Separately inventory compiler runtime auxiliaries. -/

elab "#audit_recovery" : command => do
  let env ← getEnv
  let modules : Array Name := #[`Recovery.Model, `Recovery.Guard, `Recovery.Safety,
    `Recovery.Lifecycle, `Recovery.Frame, `Recovery.Export]
  let allowed : Array Name := #[`propext, `Quot.sound, `Classical.choice]
  let mut count := 0
  let mut runtimeCount := 0
  let mut safeNames : Array Name := #[]
  for (name, info) in env.constants.toList do
    let mod := match env.getModuleIdxFor? name with
      | some i => env.header.moduleNames[i.toNat]!
      | none => env.header.mainModule
    if modules.contains mod then
      let runtime := match info with
        | .defnInfo value => value.safety != .safe
        | _ => info.isUnsafe
      if runtime then
        if let .thmInfo _ := info then
          throwError "theorem excluded by runtime classification: {name}"
        logInfo m!"RECOVERY_RUNTIME\t{mod}\t{name}"
        runtimeCount := runtimeCount + 1
      else
        if let .axiomInfo _ := info then
          throwError "new safe slice axiom: {name}"
        safeNames := safeNames.push name
        logInfo m!"RECOVERY_AUDIT\t{mod}\t{name}"
        count := count + 1
  if count == 0 then throwError "empty slice audit"
  -- Shared visited set: the closure is rooted at EVERY safe declaration.
  let (_, closure) := ((safeNames.forM CollectAxioms.collect).run env).run {}
  for ax in closure.axioms do
    if !allowed.contains ax then
      throwError "unapproved transitive axiom in safe-root union: {ax}"
  logInfo m!"RECOVERY_AXIOMS\t{closure.axioms.toList}"
  logInfo m!"RECOVERY_AUDIT_COUNT\t{count}\t{runtimeCount}"

#audit_recovery
