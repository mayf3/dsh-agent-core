import Admission
import Conformance
import Lean

/- Audit every safe compiled declaration owned by either slice module,
including generated/private definitions outside the public namespace.
The only allowed logical axioms are Lean's standard three. They are reported
per declaration, not hidden by a theorem-name allowlist. Compiler-generated
unsafe implementation helpers are inventoried separately and are not proofs.
-/
open Lean Elab Command

elab "#audit_scheduler_slice" : command => do
  let env ← getEnv
  let some admissionIdx := env.getModuleIdx? `Admission
    | throwError "Admission module missing"
  let some conformanceIdx := env.getModuleIdx? `Conformance
    | throwError "Conformance module missing"
  let declarations := env.constants.toList.filter fun (name, _) =>
    env.getModuleIdxFor? name == some admissionIdx ||
    env.getModuleIdxFor? name == some conformanceIdx
  if declarations.isEmpty then throwError "Empty slice declaration inventory"
  let allowed := [`propext, `Classical.choice, `Quot.sound]
  let mut safeCount := 0
  let mut unsafeCount := 0
  for (name, info) in declarations do
    if info.isUnsafe || info.isPartial then
      if info.isTheorem then throwError "A theorem cannot be excluded: {name}"
      unsafeCount := unsafeCount + 1
      logInfo m!"NONPROOF_GENERATED|{name}|unsafe={info.isUnsafe}|partial={info.isPartial}"
    else
      match info with
      | .axiomInfo _ => throwError "Slice-owned axiom: {name}"
      | _ => pure ()
      let axioms ← collectAxioms name
      for ax in axioms do
        unless allowed.contains ax do
          throwError "Disallowed axiom {ax} in {name}"
      safeCount := safeCount + 1
      let labels := String.intercalate "," (axioms.toList.map toString)
      logInfo m!"AXIOMS|{name}|{labels}"
  logInfo m!"AUDIT_COMPLETE|safe={safeCount}|unsafe_generated={unsafeCount}"

#audit_scheduler_slice
