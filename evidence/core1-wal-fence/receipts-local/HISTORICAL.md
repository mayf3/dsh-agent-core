# Historical run receipts (not evidence for the current implementation)

Layout:

- The top-level files in this directory are the byte-for-byte contents of
  commit `c664e6db3` (a run at `core_revision 04e070155...`). They are kept
  unchanged as historical evidence and are **not** evidence for the current
  tree.
- `superseded-e6b0f63/` holds four files added by `e6b0f63bc` during the
  review-fix batch (`adapter-lost-ack-restored.json` binds
  `sut_revision 20da8c9b...`, plus the three v1 `mutation-record-*.json`).
  They are also historical and superseded by the v3 records produced by the
  current chain; they are not evidence for the current tree either.

Current runs write to `runs/<UTC>/` (git-ignored) or to `CORE1_OUT`; CI uploads
them as a per-run artifact. Every current receipt binds the revision it
actually tested (`run-metadata.json` / `chain-receipt.json`), and the final
graph, resolved mapping and execution receipts are preserved under the run
directory and recursively hashed by `chain-receipt.json`.
