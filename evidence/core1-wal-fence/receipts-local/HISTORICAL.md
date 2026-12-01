# Historical run receipts (do not treat as current)

These receipts were produced by an earlier revision of the chain
(`chain-receipt.json` records `core_revision 04e070155...`) with the pre-review
scenario/mutation logic. They are kept byte-for-byte as historical evidence and
are **not** evidence for the current implementation.

Current runs write to `runs/<UTC>/` (git-ignored) or to `CORE1_OUT`; CI uploads
them as the `core1-receipts` artifact. Each current receipt binds the revision
actually tested and records it in `run-metadata.json` / `chain-receipt.json`.
