# Workflow progress and custody

This is a verification target for WEC V5 (004, 005, 008), PPR V2
(EKRWAE 001–006) and SRE V2. It does not authorize a new ingress.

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

## Executable boundaries

The default verifier additionally imports the product decision functions,
opens a native three-generation ledger and compares 4,096 combinations
plus 16 classifications with Lean. Its emitted hashes identify inputs,
not behavior. The runtime tests check what produces and consumes those
facts. The workflow requires the exact passing test count with no skips.

* The regular WEC pass joins a persisted failed settlement check with a
  current due item, current assignee, original delivery baseline and local
  cap. Managed policy, delegation, stopped read-only observers and an
  event-only boot confer no new discovery authority. There is one moving
  keyset page per pass and a finite offer budget. A complete miss waits
  for fresh evidence. Fairness assumes a valid advancing source and
  recurring ordinary passes, not unbounded churn or a storm of restarts.
* The native issuer also checks older ended and stale paths before an
  exhaustion command, before waking the Owner and before sealing the
  receipt in the original ledger. A successful open is at the next version.
  An existing case, later resolution, wrong request ID, changed target or
  concurrent ledger revision is insufficient. Lost replies never justify
  a fourth business run. Svc's durable owner channel remains necessary
  after its transaction commits without a local confirmation.
* Dispatch in Review.lean separates the early reply, a fresh sample
  after resolving the Owner, and the locked revision at local append.
  The runtime checks eligibility again after the asynchronous lookup,
  before inspecting or invoking the Router. The final WAL comparison
  can refuse the confirmation even when the notification was admitted.
  In particular deliveryCuts exhibits the limit of revocation during a
  remote call. It cannot establish atomicity across those operations.
* A historical policy lookup carries the original recipient. A changed
  mapping vetoes that lookup before it starts. This covers the terminal
  limit, its handoff and a stale retry beyond both possible caps.
  Ineligible rows need no admission lookup. A prospective first attempt,
  an in-budget stale candidate or a candidate collecting new Owner evidence
  uses fresh resolution of the same assignee Principal. Such a read alone
  cannot authorize a new generation. All pre-plan checks still apply.
* The service-level argument applies to fully identified commands from
  one authenticated client under a stable binding. The wire test exercises
  trusted derivation and the in-process composition tests exercise the real
  runtime mount, transport and WAL against synthetic service replies.
  A service receipt is evidence about history. Separate reads do not
  create an atomic cross-service snapshot or prove a live Owner binding
  across a concurrent reassignment.

## Delivery and confirmation

Receipts.lean starts at Router admission. A single sample of the same
nonterminal activation under the delivery lock can establish a dispatch
version. All four admission paths use this operation. Neither a later
observation nor the pre-plan version can fill a missing sample. An invalid
read must still persist its next check so another due visit can run. This
argument assumes successful WAL writes and the existing oldest-due order.
The executable comparison covers 1,280 combinations of actual detail
fields and version boundaries. The runtime suite exercises the four
paths against a reopened ledger, including the delivery lock lifetime.

After a new case opens, due discovery can disappear. The existing WEC
issuer keeps the returned receipt and rechecks a bounded rotating subset
on later ordinary passes. These checks use the original activation, cap,
poller, current Owner view of the same pending case and the existing
Router correlation check. They cannot create another case or business
attempt. Later readback revisions are eligible only for confirmation of
that issued case. The fresh revision must survive the final WAL comparison.
The verifier compares 1,024 confirmation inputs. Mounted regressions
exercise actual correlations including admission by another channel.

A retry requires the same Owner projection at collection, after the
requester and activation lookups, and immediately before sealing the
admission. A change observed during admission can prevent confirmation.
It cannot retract a notification already admitted. All projections are
point-in-time reads and do not create a distributed lock.

## Cold confirmation under CTR-CWER-001 through CTR-CWER-003

A restart loses the live issuer's schedule. An ordinary enabled poll
can recover one missing escalation fact from the original command's
authorized receipt, the existing WAL, three fresh current Owner reads
and a matching admission in both native Router indexes. Only the durable
service outbox can supply a missed first delivery on this path. Neither
a lookup miss nor a later version grants permission to send. A read-only
timer has no confirmation role.

- Restart.lean models conservation, exact admission, revision checks,
  historical evidence across later reads, and fair bounded selection.
  The progress claim assumes sufficiently many uninterrupted ordinary
  polls, available reads and a continuously eligible item. Losing the
  in-memory queue on every pass can postpone a sibling indefinitely.
- Projection.lean and Witness.lean distinguish an admitted notification
  from a reservation or another message with the same key. Records
  without origin evidence cannot be upgraded. The verifier compares
  256 native decision vectors using real pending and reopened settled
  records with controlled inputs to both indexes.
- Interval.lean pins observed policy and the local admission interval
  through the append lock. A pause followed immediately by resume
  invalidates the earlier interval. A subsequent pass starts afresh.
  Old WALs do not store a historical managed flag. The proof concerns
  observed samples, the original assignee and effective attempt count.

These results depend on the service's committed and fresh observations.
The activation, Owner view and Router record are separate reads. There
is no remote atomicity claim. The confirmation cannot grant a resolution,
new execution budget, delivery or business submission. The CI runtime
group exercises the mounted consumers, durable ledger and native Router
with a synthetic service transport and child. Separate deployment and
live Agent evidence remain necessary.
