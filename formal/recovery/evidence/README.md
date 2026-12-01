# Author verification evidence

These are original author-run records, retained separately from the verification source. They do not claim that the final committed source was exercised by the earlier full candidate run. Clean integration and Linux CI receipts must be produced separately.

## Source identities

- Verification source commit: `3f94830e0cd39f7993d3252daf99ddeb819649d3`.
- Runtime parent: `2cb8810759ee90a9988d8fdae68ff26d504cef62`.
- Standalone carrier base before the public-entry repair: `397bb4025bed96f7dda69b077422fd86d5fe9c00`.
- `artifact-hashes.json` hashes the copied original artifacts. The original receipts retain their original temporary paths, commands, source hashes, tool identities, exit codes and before/after checks. Moving those receipts here does not change their content.

## Full author candidate

`author-candidate/receipt.json` records a successful complete run against the runtime parent and an uncommitted `formal/recovery` tree: `dirtyAtStart=true`. Its original SHA-256 is `5bc5f4db5a7c9b210dc604d61ad82e890f4c9e7d640c4d34e8569b9995fca3d4`.

This run used a fresh source/dependency snapshot, Lean 4.19.0, the canonical four-package dependency closure, all six proof modules and every safe compiled declaration. It recorded 160 inputs, 77 actually loaded files, 23 structural binding blocks, 461 safe declarations, 633 separately inventoried compiler-generated runtime auxiliaries, 2,352 guard combinations, 16,466 predicate/edge assertions, 13 operator cases, 12 lifecycle cases, eight semantic negative controls and all 21 public service/HTTP/API regression tests. Source, dependency and tool before/after checks passed.

The source/audit gate checker reported 22 checks. The safe-root transitive axiom union was limited to `propext`, `Classical.choice` and `Quot.sound`. Every theorem is included; no theorem is exempted as a runtime auxiliary. Full audit inventory, command logs and original TAP output are included.

Independent review subsequently found that the eighth negative-control acceptance predicate was broader than its documented semantics. The actual original shadow-mutant log already contained the intended assertion and slot-state diagnostic, but the old predicate could also have accepted some setup failures. That verifier defect is not concealed by the candidate's PASS status. The three original verifier files are preserved under `author-candidate/validator-before-review/`; the other 20 verification input files were unchanged by the correction.

## Reviewed shadow-gate correction

`shadow-gate-delta/receipt.json` records the subsequent narrow correction and fresh-copy execution. Its SHA-256 is `008106d393c54e42cc07262538214393afea934a099f33de9170d6b09b074115`. Only these verification sources changed:

- `verify.py`: `b6827d1b6b5dc0b28602123f82042b227c15d3fba8cf71905488875fd6bdf29c`.
- `checks/http_binding.py`: `c94fe37b6a22bb6c583ad3d213d344c7a665c14bb30823c2d13885f9bc3f570b`.
- `checks/checker_selftest.py`: `721c12f1858b0b21468bd27433c12f9cd27af27fb799ea9b6f5b05c962e1fd91`.

The checker now requires the first live-REAP public-service subtest to fail with `ERR_ASSERTION`, expected `LIVE_GENERATION_OWNERSHIP`, and the same test's typed diagnostic `rawCleared=true`, `slotBefore=REAP`, `slotAfter=EMPTY`, `fence=active`. A generic nonzero exit, import/setup error or unrelated assertion does not qualify.

The delta ran all 22 source/audit self-checks plus four additional shadow-predicate checks, rejected setup failure/missing diagnostic/wrong-state examples, and accepted the genuine assertion diagnostic from a fresh execution of the shadow mutant. The Node test's exit code was 1 as expected; the delta orchestrator exited 0. Source and runtime input hashes were unchanged before and after. Independent delta review closed the sole verifier blocker. No runtime or Lean mathematical source changed in this correction.

## Scope of these receipts

The runtime fixtures use isolated state, fake children and temporary loopback HTTP listeners. They do not manipulate production responsibility data, clear production fences, start business work, restart services or deploy the standalone carrier. Hash binding identifies inputs; transition proofs, complete-block structural checks, executed conformance and semantic negative controls provide the corresponding scoped evidence. This is not a proof of the entire application, the operating system, authentication security, arbitrary persistence failures, or the V4 admission/cut projection. Historical carrier baseline failures and the output/authority/environment limits in the parent README still apply.

The two raw public-shadow TAP logs retain the original reporter whitespace; `git diff --check` reports trailing spaces only on their blank diagnostic lines. Those bytes are intentionally preserved for the receipt hashes. The non-log evidence diff passes the whitespace check.
