# Workflow progress and custody

This is a verification target for WEC V5 (004, 005, 008), PPR V2
(EKRWAE 001–003) and SRE V2. It does not authorize a new ingress.

## Boundary of each claim

* One slot is the domain, origin, purpose and round. The first binding wins.
  Two different purposes may share one origin. A conflicting repeat cannot
  change its instance, pinned definition or payload. The caller must check
  for conflict and must supply an authoritative origin.
* A service move is an authenticated, newer transition on that activation.
  With an acyclic forward graph of height H and B remaining allowed returns,
  the rank is B × (H + 1) + remaining forward height. B abstracts the sum of
  the remaining edge limits on one fixed definition. An attempt costs one
  credit. An explicit new case spends its own distinct permit. Restarts and
  observations mint neither. The finite permit set is an input.
* An accepted result must refer to the same plan, visit, version, generation,
  submission, producer, digest and authorized signer. The criterion is pinned
  in the plan. Equal bytes across a return do not justify an old receipt.
  Trust in these inputs and actual evaluation of a business criterion belong
  to the respective authorities. No inference from an exit code is used.
* The budget bounds paid steps. The service theorem counts finite windows
  that have a paid event or an independently witnessed blockage. It requires
  that service assumption, not a mere clock. An arbitrarily long observation
  loop is also proved. Neither fairness of a deployed scheduler nor successful
  delivery by an external actor follows from the budget.
* The ordinary WEC consumer may report an independently proven exhausted
  generation even when an earlier settlement check failed. Read-only B1/B4
  callbacks have no such power. The original result remains unknown. A
  renewed, ended attempt needs a separate valid case. No transient error,
  timer, handoff, or blocked retry creates a business run or a permit.

## Checks

Use Lean 4.19.0 and Python 3.12 or newer. From the repository root run
`python3 -IB formal/workflow_progress/verify.py --models-only` for the
proofs, axiom inventory and semantic mutations. Each mutation must break a
designated unchanged theorem. This command emits a null native receipt.

Review.lean has two distinct scopes. In one continuous consumer epoch a
revision is considered at most once. A different process can see it again.
The service projection assumes a fixed authenticated identity, single
transaction with durable receipt and unmanaged owner outbox, an identical
command key across attempts to send that same command, and body conflict
detection. The receipt is scoped to the original activation and generation.
A retained service receipt is not a new wake or a Core escalation fact.
The proof does not infer delivery from queue insertion, persistence of a
remote service from a local log, or authority to recover an unknown effect.
The read and service transaction are separate. Service-side freshness of
the current visit remains a requirement.
