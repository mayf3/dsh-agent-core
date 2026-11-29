#!/usr/bin/env bash
# CORE-1 consumer verification chain (one-command local reproduction).
#
# Environment:
#   CORE1_REPO            Core repo to verify (default: derived from this script)
#   CORE1_PRIMITIVES_DIR  pinned primitives checkout (default: sibling ../primitives)
#   CORE1_OUT             receipt output dir (default: evidence/core1-wal-fence/receipts-local)
# Requires: node 26.7.0, python3 >= 3.12, git. Everything runs offline against
# isolated scratch trees, tmpdir ledgers and 127.0.0.1 loopback sockets.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_REPO="${CORE1_REPO:-$(cd "$HERE/../.." && git rev-parse --show-toplevel)}"
PRIMITIVES="${CORE1_PRIMITIVES_DIR:-$(cd "$HERE/../../.." 2>/dev/null && echo "$PWD/primitives")}"
OUT="${CORE1_OUT:-$HERE/receipts-local}"
PIN_COMMIT="$(python3 -c "import json;print(json.load(open('$HERE/primitives-pin.json'))['primitives_commit'])")"
HEAD_SHA="$(git -C "$CORE_REPO" rev-parse HEAD)"
TABLE="$HERE/decision-table.tsv"
HERE="$(cd "$HERE" && pwd -P)"
rm -rf "$OUT" && mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd -P)"
WORK="$(mktemp -d /tmp/core1-chain-XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
echo "== CORE-1 chain: core=$HEAD_SHA primitives=$PIN_COMMIT out=$OUT"

# --- step 1: pinned primitives receipt freshness + pin integrity -------------
echo "== [1/9] primitives pin + receipt freshness"
ACTUAL_PIN="$(git -C "$PRIMITIVES" rev-parse HEAD)"
[ "$ACTUAL_PIN" = "$PIN_COMMIT" ] || { echo "primitives checkout is $ACTUAL_PIN, pin says $PIN_COMMIT" >&2; exit 1; }
(cd "$PRIMITIVES" && python3 tools/verify_lean.py --check-receipt) > "$OUT/pin-receipt-check.json"
python3 - "$OUT/pin-receipt-check.json" <<'PY'
import json, sys
verdict = json.load(open(sys.argv[1]))
assert verdict["status"] == "RECEIPT_CURRENT", verdict
print("   primitives receipt:", verdict["status"])
PY

# --- step 2: scratch tree under test ------------------------------------------
echo "== [2/9] scratch tree (committed bytes, mapping hashes resolved)"
SCRATCH="$WORK/core-under-test"
mkdir -p "$SCRATCH"
SCRATCH="$(cd "$SCRATCH" && pwd -P)"
mkdir -p "$SCRATCH/evidence/core1-wal-fence/receipts"
cp "$PRIMITIVES/lean-verification.json" \
   "$SCRATCH/evidence/core1-wal-fence/receipts/primitives-lean-verification.json"
git -C "$CORE_REPO" archive "$HEAD_SHA" | tar -x -C "$SCRATCH"
python3 "$HERE/resolve-mapping.py" "$SCRATCH" "$HEAD_SHA"
CODE_TREE_SHA="$(git -C "$CORE_REPO" rev-parse "$HEAD_SHA^{tree}")"
ARCHIVE_SHA="$(git -C "$CORE_REPO" archive "$HEAD_SHA" | python3 -c "import hashlib,sys;print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())")"
python3 - "$SCRATCH" "$ARCHIVE_SHA" "$WORK/code-anchors.json" <<'PY'
import hashlib, json, sys
from pathlib import Path
scratch, archive_sha, out = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
decision = json.loads((scratch / "evidence/core1-wal-fence/decision-table.provenance.json").read_text())
anchor_file = scratch / "packages/workflow-execution/src/ledger-events.js"
events = ["blockResolution", "beginDelivery", "confirmDelivery", "observeUnknown",
          "rejectAfterStart", "reconcileSettled", "reconcileNeedsReview",
          "readOnlyRecheck", "recordHandoffMetadata"]
anchors = {"__code_root_sha256__": archive_sha,
           "__model_sha256__": decision["generated_from"]["decision_lean_sha256"]}
for event in events:
    anchors[event] = {"path": "packages/workflow-execution/src/ledger-events.js",
                      "sha256": hashlib.sha256(anchor_file.read_bytes()).hexdigest()}
out.write_text(json.dumps(anchors, indent=2) + "\n")
print("   code anchors written")
PY

# --- step 3: focused real-implementation tests --------------------------------
echo "== [3/9] focused observation-cas suites (real children, SIGKILL, loopback)"
(cd "$SCRATCH" && node --test \
  packages/workflow-execution/test/observation-cas/blocked-recovery.test.js \
  packages/workflow-execution/test/observation-cas/blocked-recovery-restart.test.js \
  packages/workflow-execution/test/observation-cas/blocked-refusal.test.js \
  packages/workflow-execution/test/observation-cas/ledger-identity.test.js \
  packages/workflow-execution/test/observation-cas/engine-races.test.js \
  packages/workflow-execution/test/observation-cas/planned-reconciliation.test.js \
  packages/workflow-execution/test/observation-cas/stale-guards.test.js \
  > "$OUT/focused-tests.tap") && echo "   focused suites: pass" || { echo "focused suites FAILED" >&2; tail -20 "$OUT/focused-tests.tap" >&2; exit 1; }

# --- step 4: assumption probes (executed, then audited) -----------------------
echo "== [4/9] assumption probes"
NODE_BIN="$(command -v node)"
python3 "$HERE/write-contexts.py" --primitives "$PRIMITIVES" --out "$WORK/contexts" \
  --scope "$HERE/probe-scope.json" > "$OUT/probe-contexts-summary.json"
run_probe() { # kind -> executes and audits one probe; requires PASS
  local kind="$1" output="$2"
  set +e
  python3 "$PRIMITIVES/tools/assumption_freshness.py" run \
    --context "$WORK/contexts/context-$kind.json" \
    --scope "$HERE/probe-scope.json" \
    --cwd "$SCRATCH" \
    --input "probe=$SCRATCH/packages/workflow-execution/test-support/recovery-assumption-probe.mjs" \
    --output "$output" \
    -- "$NODE_BIN" "$SCRATCH/packages/workflow-execution/test-support/recovery-assumption-probe.mjs" "$kind" \
    > /dev/null 2>&1
  local rc=$?
  set -e
  python3 "$PRIMITIVES/tools/assumption_freshness.py" check \
    --context "$WORK/contexts/context-$kind.json" --receipt "$output" > /dev/null
  echo "   probe $kind: PASS (tool rc=$rc)"
}
run_probe_expect() { # kind, expected_status, output, extra_arg(optional)
  local kind="$1" want="$2" output="$3" extra="${4:-}" EXTRA_ARG="$4"
  set +e
  python3 "$PRIMITIVES/tools/assumption_freshness.py" run \
    --context "$WORK/contexts/context-$kind.json" \
    --scope "$HERE/probe-scope.json" \
    --cwd "$SCRATCH" \
    --input "probe=$SCRATCH/packages/workflow-execution/test-support/recovery-assumption-probe.mjs" \
    --output "$output" \
    -- "$NODE_BIN" "$SCRATCH/packages/workflow-execution/test-support/recovery-assumption-probe.mjs" "$kind" $extra \
    > /dev/null 2>&1
  set -e
  local got; got="$(python3 -c "import json;print(json.load(open('$output'))['status'])")"
  if [ "$got" != "$want" ]; then
    echo "probe $kind: got $got, want $want (extra arg: '$extra')" >&2
    python3 -c "import json;d=json.load(open('$output'));print('kind:',d['execution_kind'],'exit:',d['exit_code'],'evidence:',json.dumps(d['evidence']),'cmd:',d['command'])" >&2
    set +e
    "$NODE_BIN" "$SCRATCH/packages/workflow-execution/test-support/recovery-assumption-probe.mjs" "$kind" "${EXTRA_ARG:-}" ; direct_rc=$?
    set -e
    echo "   direct rerun rc=$direct_rc (fixture alive: $(kill -0 "${FIXPID:-0}" 2>/dev/null && echo yes || echo no/na))" >&2
    exit 1
  fi
  echo "   probe $kind: $got (as required)"
}
for kind in ledger runtime; do
  run_probe "$kind" "$OUT/probe-$kind.json"
done

# Router readback probe: the probe expects a live loopback fixture serving the
# original correlation receipt; the Batch 3 lose/recover scenario is replayed.
PROBE_MJS="$SCRATCH/packages/workflow-execution/test-support/recovery-assumption-probe.mjs"
ROUTER_FIFO="$WORK/router-fixture-stdin"
ROUTER_OUT="$WORK/router-fixture.out"
mkfifo "$ROUTER_FIFO"
"$NODE_BIN" "$PROBE_MJS" router-fixture < "$ROUTER_FIFO" > "$ROUTER_OUT" &
FIXPID=$!
exec 3>"$ROUTER_FIFO"
cleanup_fixture() { printf 'stop\n' >&3 2>/dev/null || true; wait "$FIXPID" 2>/dev/null || true; }
trap 'cleanup_fixture; rm -rf "$WORK"' EXIT
for _ in $(seq 1 50); do
  grep -q '"port"' "$ROUTER_OUT" 2>/dev/null && break
  kill -0 "$FIXPID" 2>/dev/null || { echo "router fixture exited early" >&2; cat "$ROUTER_OUT" >&2; exit 1; }
  sleep 0.2
done
PORT="$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['port'])" "$ROUTER_OUT")"
echo "   router fixture listening on 127.0.0.1:$PORT"
run_probe_expect router PASS "$OUT/probe-router.json" "$PORT"
printf 'unavailable\n' >&3; sleep 0.3
run_probe_expect router FAIL "$OUT/probe-router-fail.json" "$PORT"
printf 'ready\n' >&3; sleep 0.3
run_probe_expect router PASS "$OUT/probe-router-recovered.json" "$PORT"
cleanup_fixture
trap - EXIT
echo "   router lose/recover scenario: FAIL then PASS recorded"

# --- step 5: adapter + oracle scenarios ---------------------------------------
echo "== [5/9] adapter scenarios"
write_suite() { # scenario, core_dir, mutation_patch(optional), evidence(optional)
  local args=(--scenario "$1" --primitives "$PRIMITIVES" --core "$2" --head "$HEAD_SHA" \
              --mapping-file "$SCRATCH/evidence/core1-wal-fence/CORE1-MAPPING.md" \
              --table "$TABLE" --out "$WORK/suite-$1.json")
  [ -n "${3:-}" ] && args+=(--mutation "$3")
  [ -n "${4:-}" ] && args+=(--evidence "$4")
  python3 "$HERE/write-suite.py" "${args[@]}" > /dev/null
  echo "$WORK/suite-$1.json"
}
expected_status() {
  case "$1" in
    normal-success|fixed|before-wal|stale-generation) echo "TRACE_CONFORMANT" ;;
    after-wal|lost-ack) echo "UNKNOWN" ;;
    *) echo "UNKNOWN" ;;
  esac
}
for scenario in normal-success fixed before-wal after-wal lost-ack stale-generation; do
  suite="$(write_suite "$scenario" "$SCRATCH")"
  set +e
  python3 "$PRIMITIVES/tools/project_adapter.py" run "$suite" \
    --output "$OUT/adapter-$scenario.json" > /dev/null 2>"$OUT/adapter-$scenario.stderr"
  rc=$?
  set -e
  status="$(python3 -c "import json;print(json.load(open('$OUT/adapter-$scenario.json'))['status'])")"
  want="$(expected_status "$scenario")"
  want_rc=0; [ "$want" = "UNKNOWN" ] && want_rc=1
  if [ "$status" != "$want" ] || [ "$rc" != "$want_rc" ]; then
    echo "scenario $scenario: got $status/rc=$rc, want $want/rc=$want_rc" >&2
    exit 1
  fi
  echo "   $scenario: $status (rc=$rc)"
done

# --- step 6: mutations (semantic disagreement required) -----------------------
echo "== [6/9] mutation negative controls"
MUTATIONS=(
  "dropped-wal|fixed"
  "post-wal-router|lost-ack"
  "stale-generation|stale-generation"
)
declare -A UNUSED_GUARD 2>/dev/null || true
for entry in "${MUTATIONS[@]}"; do
  IFS='|' read -r patch_name scenario <<<"$entry"
  mscratch="$WORK/mut-$patch_name"
  rm -rf "$mscratch"; mkdir -p "$mscratch"
  git -C "$CORE_REPO" archive "$HEAD_SHA" | tar -x -C "$mscratch"
  patch_src="$PRIMITIVES/docs/evidence-graph-fixtures/core/batch4_mutations/$patch_name.patch"
  # Touched paths come from the patch itself, never a hand-written map.
  touched=()
  while read -r _add _del path; do touched+=("$path"); done < <(git apply --numstat "$patch_src")
  [ "${#touched[@]}" -gt 0 ] || { echo "patch $patch_name declares no paths" >&2; exit 1; }
  baseline_file="$WORK/mut-$patch_name-baseline.tsv"
  : > "$baseline_file"
  for f in "${touched[@]}"; do
    if [ -f "$SCRATCH/$f" ]; then printf '%s\t%s\n' "$f" "$(shasum -a 256 "$SCRATCH/$f" | cut -d' ' -f1)" >> "$baseline_file"
    else printf '%s\tMISSING\n' "$f" >> "$baseline_file"; fi
  done
  (cd "$mscratch" && git apply "$patch_src")
  # The patch must actually change each declared input.
  while IFS=$'\t' read -r f pre; do
    post=$([ -f "$mscratch/$f" ] && shasum -a 256 "$mscratch/$f" | cut -d' ' -f1 || echo MISSING)
    [ "$post" != "$pre" ] || { echo "patch $patch_name did not change $f" >&2; exit 1; }
  done < "$baseline_file"
  suite="$(write_suite "$scenario" "$mscratch" "$patch_src")"
  set +e
  python3 "$PRIMITIVES/tools/project_adapter.py" run "$suite" \
    --output "$OUT/mutation-$patch_name.json" > /dev/null 2>&1
  rc=$?
  set -e
  status="$(python3 -c "import json;print(json.load(open('$OUT/mutation-$patch_name.json'))['status'])")"
  baseline_status="$(python3 -c "import json;print(json.load(open('$OUT/adapter-$scenario.json'))['status'])")"
  if [ "$status" = "TRACE_CONFORMANT" ] || [ "$status" = "$baseline_status" ]; then
    echo "mutation $patch_name not distinguishable from baseline ($status vs $baseline_status)" >&2
    exit 1
  fi
  (cd "$mscratch" && git apply -R "$patch_src")
  while IFS=$'\t' read -r f pre; do
    post=$([ -f "$mscratch/$f" ] && shasum -a 256 "$mscratch/$f" | cut -d' ' -f1 || echo MISSING)
    [ "$post" = "$pre" ] || { echo "restore mismatch for $f after reversing $patch_name" >&2; exit 1; }
  done < "$baseline_file"
  python3 - "$OUT" "$patch_name" "$scenario" "$status" "$rc" "$baseline_status" "$baseline_file" <<'PY'
import json, sys
from pathlib import Path
out, name, scenario, status, rc, baseline, baseline_file = sys.argv[1:8]
files = {}
for line in Path(baseline_file).read_text().splitlines():
    path, digest = line.split("\t")
    files[path] = digest
record = {"schema": "core1-mutation-record/v1", "mutation": name, "scenario": scenario,
          "touched_paths": files, "baseline_status": baseline,
          "mutated_status": status, "mutated_exit_code": int(rc),
          "restored_status": "byte-identical to baseline (checked per touched path)"}
(Path(out) / f"mutation-record-{name}.json").write_text(json.dumps(record, indent=2) + "\n")
PY
  echo "   mutation $patch_name [$scenario]: baseline $baseline_status -> mutated $status (rc=$rc); touched+restored verified"
done
# Restored-tree scenario must equal its baseline (lost-ack stays UNKNOWN).
set +e
suite="$(write_suite lost-ack "$SCRATCH")"
python3 "$PRIMITIVES/tools/project_adapter.py" run "$suite" \
  --output "$OUT/adapter-lost-ack-restored.json" > /dev/null 2>&1
restored_rc=$?
set -e
restored="$(python3 -c "import json;print(json.load(open('$OUT/adapter-lost-ack-restored.json'))['status'])")"
[ "$restored" = "UNKNOWN" ] || { echo "restored lost-ack is $restored, expected UNKNOWN" >&2; exit 1; }
echo "   restore control: lost-ack back to UNKNOWN"

# --- step 7: restore positive control ------------------------------------------
echo "== [7/9] restore positive control (gated with fresh probe + trace receipts)"
suite="$(write_suite fixed "$SCRATCH")"
python3 "$PRIMITIVES/tools/project_adapter.py" run "$suite" \
  --output "$OUT/adapter-fixed-restore.json" > /dev/null 2>&1
[ $? -eq 0 ] || { echo "restore positive control failed" >&2; exit 1; }
echo "   restore positive control: TRACE_CONFORMANT"

# --- step 8: trace segment + negative controls ---------------------------------
echo "== [8/9] trace segment + negative controls"
python3 "$HERE/trace-check.py" --receipt "$OUT/adapter-fixed.json" --primitives "$PRIMITIVES" \
  --out "$OUT/trace" --code-revision "$HEAD_SHA" \
  --model-revision "9500d8e24730fdbce334b8fdcde71830838c21f4" \
  --mapping-file "$SCRATCH/evidence/core1-wal-fence/CORE1-MAPPING.md" \
  --code-anchors "$WORK/code-anchors.json" > "$OUT/trace-check-summary.json"
python3 - "$OUT/trace-check-summary.json" <<'PY'
import json, sys
summary = json.load(open(sys.argv[1]))
assert summary["failed"] == [], summary
print("   trace:", summary["results"])
PY

# --- step 9: evidence graph over the annotated mapping -------------------------
echo "== [9/9] evidence graph build + validate (with executed receipts present)"
mkdir -p "$SCRATCH/evidence/core1-wal-fence/receipts"
cp "$OUT/trace/trace-check-receipt.json" "$SCRATCH/evidence/core1-wal-fence/receipts/" 2>/dev/null || true
for f in probe-ledger probe-runtime probe-router; do
  [ -f "$OUT/$f.json" ] && cp "$OUT/$f.json" "$SCRATCH/evidence/core1-wal-fence/receipts/"
done
for f in adapter-fixed adapter-normal-success mutation-dropped-wal; do
  [ -f "$OUT/$f.json" ] && cp "$OUT/$f.json" "$SCRATCH/evidence/core1-wal-fence/receipts/"
done
python3 "$HERE/resolve-mapping.py" "$SCRATCH" "$HEAD_SHA"
(cd "$SCRATCH" && python3 "$PRIMITIVES/tools/evidence_graph.py" build --project .) \
  > "$OUT/evidence-graph-build.json"
(cd "$SCRATCH" && python3 "$PRIMITIVES/tools/evidence_graph.py" validate --project .) \
  > "$OUT/evidence-graph-validate.json" \
  || { echo "evidence graph validate FAILED" >&2
       python3 -c "import json;d=json.load(open('$OUT/evidence-graph-validate.json'));print(json.dumps(d.get('failure_codes'),indent=1))" >&2
       exit 1; }
echo "   graph validate: PASS"

# --- summary receipt ------------------------------------------------------------
python3 - "$OUT" "$HEAD_SHA" "$PIN_COMMIT" "$ARCHIVE_SHA" <<'PY'
import hashlib, json, sys
from datetime import datetime, timezone
from pathlib import Path
out, head, pin, tree = Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
files = sorted(p for p in out.iterdir() if p.is_file())
receipt = {
  "schema": "core1-chain-receipt/v1",
  "core_revision": head,
  "core_archive_sha256": tree,
  "primitives_pin": pin,
  "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
  "receipts": {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in files},
  "command": "evidence/core1-wal-fence/run-chain.sh",
}
(out / "chain-receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
print(json.dumps({"chain_receipt": str(out / "chain-receipt.json"),
                  "receipt_count": len(receipt["receipts"])}, indent=1))
PY
echo "== CORE-1 chain COMPLETE"
