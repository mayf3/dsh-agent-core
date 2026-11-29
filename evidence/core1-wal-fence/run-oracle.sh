#!/usr/bin/env bash
# Oracle worker wrapper: resolves the pinned primitives checkout and serves the
# project-adapter JSONL protocol via tools/execution_recovery_oracle.py.
set -euo pipefail
CORE1_PRIMITIVES_DIR="${CORE1_PRIMITIVES_DIR:-$PWD/../primitives}"
TABLE="$PWD/evidence/core1-wal-fence/decision-table.tsv"
[ -f "$TABLE" ] || { echo "decision table missing: $TABLE" >&2; exit 2; }
exec python3 "$CORE1_PRIMITIVES_DIR/tools/execution_recovery_oracle.py" --table "$TABLE"
