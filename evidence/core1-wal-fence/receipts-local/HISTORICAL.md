# Historical run receipts (not evidence for the current implementation)

These files are the byte-for-byte contents of commit `c664e6db3` (produced at
`core_revision 04e070155...`). They are preserved unchanged as historical
evidence and are **not** evidence for the current tree.

Current runs write to `runs/<UTC>/` (git-ignored) or to `CORE1_OUT`; CI uploads
them as the `core1-receipts` artifact. Every current receipt binds the revision
it actually tested (`run-metadata.json` / `chain-receipt.json`) and its final
graph + execution receipts are copied into `<run>/artifacts/`.
