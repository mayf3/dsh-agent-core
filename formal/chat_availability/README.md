# Chat Availability, Non-Interference & Total Load Compatibility (`formal/chat_availability`)

Pinned Lean 4.19.0 model, compiled-environment axiom audit, and 3 negative-control
checks proving that safety fences, tightened capacity caps, and transient storage
faults cannot permanently block interactive human chat.

## Proved Properties (`ChatAvailability.lean`, 13 theorems)

1. **Total Load Compatibility**: Valid legacy durable stores—even when legacy
   abandonment declarations exceed `32` or legacy runtime epochs exceed
   `MAX_RUNTIME_EPOCHS`—always load to `ready` without setting
   `startupBlocked`, compacting runtime epochs deterministically.
2. **Auxiliary Fault Store Isolation**: A corrupt `.faults.json` degrades
   fault observability only and never blocks valid store loading or chat admission.
3. **Interactive Chat Non-Interference**: Background `managedTx` fences
   (`outcome_unknown` from workflows, schedulers, or inter-agent deliveries)
   continue fencing `managedTx` while never blocking `interactiveChat`.
4. **No Absorbing Transient Failure & Bounded REAP Recovery**: Transient write
   failures enter recoverable `degradedWrite` (keeping `interactiveChat` alive
   and returning to `ready` once disk health recovers), wedged `REAP` slots
   release within `maxReapWait`, and history rotation stays within cap.

## Verification

```bash
python3 formal/chat_availability/verify.py --lean lean --out /tmp/core-chat-availability-evidence
```
