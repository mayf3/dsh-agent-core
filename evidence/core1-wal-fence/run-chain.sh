#!/usr/bin/env bash
# CORE-1 consumer verification chain (one-command local reproduction).
#
# Every run writes to its own directory (default runs/<UTC>), preserving older
# receipts. Receipts bind the revision actually under test. CI passes
# CORE1_OUT under $RUNNER_TEMP and uploads it as an artifact.
#
# Requires: node (pinned 26.7.0), python3 >= 3.12, git, bash.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HERE="$(cd "$HERE" && pwd -P)"
CORE_REPO="${CORE1_REPO:-$(cd "$HERE/../.." && git rev-parse --show-toplevel)}"
PRIMITIVES="${CORE1_PRIMITIVES_DIR:-$(cd "$HERE/../../.." 2>/dev/null && echo "$PWD/primitives")}"
OUT="${CORE1_OUT:-$HERE/runs/$(date -u +%Y%m%dT%H%M%SZ)}"
PIN_COMMIT="$(python3 -c "import json;print(json.load(open('$HERE/primitives-pin.json'))['primitives_commit'])")"
HEAD_SHA="$(git -C "$CORE_REPO" rev-parse HEAD)"
TABLE="$HERE/decision-table.tsv"
ANCHOR="$HERE/core1-mapping-revision.json"
MAPPING_REL="evidence/core1-wal-fence/CORE1-MAPPING.md"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd -P)"
WORK="$(mktemp -d /tmp/core1-chain-XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
echo "== CORE-1 chain: core=$HEAD_SHA primitives=$PIN_COMMIT out=$OUT"
python3 - "$OUT" "$HEAD_SHA" "$PIN_COMMIT" <<'PY'
import json, sys
from datetime import datetime, timezone
from pathlib import Path
out, head, pin = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
(out / "run-metadata.json").write_text(json.dumps({
    "schema": "core1-run-metadata/v1", "tested_revision": head,
    "primitives_pin": pin,
    "started_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "branch": __import__("subprocess").run(
        ["git", "rev-parse", "--abbrev-ref", "HEAD"], capture_output=True, text=True).stdout.strip(),
    "note": "receipts in this directory are bound to tested_revision; a later commit "
            "carrying them is a different carrier, not a new run",
    "ci": {"github_sha": __import__("os").environ.get("GITHUB_SHA"),
           "github_ref": __import__("os").environ.get("GITHUB_REF"),
           "github_run_id": __import__("os").environ.get("GITHUB_RUN_ID"),
           "pr_head": __import__("os").environ.get("CORE1_PR_HEAD"),
           "pr_base": __import__("os").environ.get("CORE1_PR_BASE")}}, indent=2) + "\n")
PY

# --- step 1: pins, receipt freshness, mapping anchor --------------------------
echo "== [1/9] pins + receipt freshness + mapping anchor"
ACTUAL_PIN="$(git -C "$PRIMITIVES" rev-parse HEAD)"
[ "$ACTUAL_PIN" = "$PIN_COMMIT" ] || { echo "primitives checkout is $ACTUAL_PIN, pin says $PIN_COMMIT" >&2; exit 1; }
(cd "$PRIMITIVES" && python3 tools/verify_lean.py --check-receipt) > "$OUT/pin-receipt-check.json"
python3 -c "import json,sys;v=json.load(open('$OUT/pin-receipt-check.json'));assert v['status']=='RECEIPT_CURRENT',v;print('   primitives receipt:',v['status'])"
COMMITTED_DOC_SHA="$(git -C "$CORE_REPO" show "$HEAD_SHA:$MAPPING_REL" | python3 -c "import hashlib,sys;print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())")"
ANCHOR_SHA="$(python3 -c "import json;print(json.load(open('$ANCHOR'))['mapping_sha256'])")"
[ "$COMMITTED_DOC_SHA" = "$ANCHOR_SHA" ] || { echo "mapping anchor drift: committed=$COMMITTED_DOC_SHA anchor=$ANCHOR_SHA" >&2; exit 1; }
echo "   mapping anchor: OK"

# --- step 2: scratch tree under test ------------------------------------------
echo "== [2/9] scratch tree"
SCRATCH="$WORK/core-under-test"
mkdir -p "$SCRATCH"
git -C "$CORE_REPO" archive "$HEAD_SHA" | tar -x -C "$SCRATCH"
SCRATCH="$(cd "$SCRATCH" && pwd -P)"
TESTED_TABLE="$SCRATCH/evidence/core1-wal-fence/decision-table.tsv"
TESTED_ANCHOR="$SCRATCH/evidence/core1-wal-fence/core1-mapping-revision.json"
mkdir -p "$SCRATCH/evidence/core1-wal-fence/receipts"
cp "$PRIMITIVES/lean-verification.json" \
   "$SCRATCH/evidence/core1-wal-fence/receipts/primitives-lean-verification.json"
ARCHIVE_SHA="$(git -C "$CORE_REPO" archive "$HEAD_SHA" | python3 -c "import hashlib,sys;print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())")"
python3 "$HERE/resolve-mapping.py" "$SCRATCH" "$HEAD_SHA" "$PRIMITIVES"
echo "   code archive sha: ${ARCHIVE_SHA:0:16}"

# --- step 3: focused real-implementation tests --------------------------------
echo "== [3/9] focused suites (engine dispatch, real children, SIGKILL, loopback)"
set +e
(cd "$SCRATCH" && node --test \
  packages/workflow-execution/test/core1-engine-dispatch.test.js \
  > "$OUT/focused-engine.tap" 2>&1)
ENGINE_RC=$?
(cd "$SCRATCH" && node --test \
  packages/workflow-execution/test/observation-cas/blocked-recovery.test.js \
  packages/workflow-execution/test/observation-cas/blocked-recovery-restart.test.js \
  packages/workflow-execution/test/observation-cas/blocked-refusal.test.js \
  packages/workflow-execution/test/observation-cas/ledger-identity.test.js \
  packages/workflow-execution/test/observation-cas/engine-races.test.js \
  packages/workflow-execution/test/observation-cas/planned-reconciliation.test.js \
  packages/workflow-execution/test/observation-cas/stale-guards.test.js \
  > "$OUT/focused-observation-cas.tap" 2>&1)
OBS_RC=$?
set -e
[ "$ENGINE_RC" = 0 ] || { echo "engine dispatch suite FAILED (rc=$ENGINE_RC)" >&2; tail -20 "$OUT/focused-engine.tap" >&2; exit 1; }
[ "$OBS_RC" = 0 ] || { echo "observation-cas suites FAILED (rc=$OBS_RC)" >&2; tail -20 "$OUT/focused-observation-cas.tap" >&2; exit 1; }
echo "   focused suites: engine pass; observation-cas pass"

# --- step 4: assumption probes (executed, then audited) -----------------------
echo "== [4/9] assumption probes"
NODE_BIN="$(command -v node)"
python3 "$HERE/write-contexts.py" --primitives "$PRIMITIVES" --root "$SCRATCH" --out "$WORK/contexts" \
  --graph-out "$SCRATCH/evidence/core1-wal-fence/receipts" \
  --scope "$SCRATCH/evidence/core1-wal-fence/probe-scope.json" --head "$HEAD_SHA" > "$OUT/probe-contexts-summary.json"
run_probe() { # kind, output
  local kind="$1" output="$2"
  python3 "$PRIMITIVES/tools/assumption_freshness.py" run \
    --context "$WORK/contexts/context-$kind.json" \
    --scope "$SCRATCH/evidence/core1-wal-fence/probe-scope.json" --cwd "$SCRATCH" \
    --input "probe=$SCRATCH/packages/workflow-execution/test-support/recovery-assumption-probe.mjs" \
    --output "$output" \
    -- "$NODE_BIN" "$SCRATCH/packages/workflow-execution/test-support/recovery-assumption-probe.mjs" "$kind" \
    > /dev/null
  python3 "$PRIMITIVES/tools/assumption_freshness.py" check \
    --context "$WORK/contexts/context-$kind.json" --receipt "$output" > /dev/null
  echo "   probe $kind: PASS"
}
run_probe_expect() { # kind, want, output, extra
  local kind="$1" want="$2" output="$3" extra="${4:-}"
  set +e
  python3 "$PRIMITIVES/tools/assumption_freshness.py" run \
    --context "$WORK/contexts/context-$kind.json" \
    --scope "$SCRATCH/evidence/core1-wal-fence/probe-scope.json" --cwd "$SCRATCH" \
    --input "probe=$SCRATCH/packages/workflow-execution/test-support/recovery-assumption-probe.mjs" \
    --output "$output" \
    -- "$NODE_BIN" "$SCRATCH/packages/workflow-execution/test-support/recovery-assumption-probe.mjs" "$kind" $extra \
    > /dev/null 2>&1
  set -e
  local got; got="$(python3 -c "import json;print(json.load(open('$output'))['status'])")"
  [ "$got" = "$want" ] || { echo "probe $kind: got $got, want $want" >&2; exit 1; }
  echo "   probe $kind: $got (as required)"
}
run_probe ledger "$OUT/probe-ledger.json"
run_probe runtime "$OUT/probe-runtime.json"
PROBE_MJS="$SCRATCH/packages/workflow-execution/test-support/recovery-assumption-probe.mjs"
FIFO="$WORK/router-fixture-stdin"; ROUTER_OUT="$WORK/router-fixture.out"
mkfifo "$FIFO"
"$NODE_BIN" "$PROBE_MJS" router-fixture < "$FIFO" > "$ROUTER_OUT" &
FIXPID=$!
exec 3>"$FIFO"
cleanup_fixture() { printf 'stop\n' >&3 2>/dev/null || true; wait "$FIXPID" 2>/dev/null || true; }
trap 'cleanup_fixture; rm -rf "$WORK"' EXIT
for _ in $(seq 1 50); do
  grep -q '"port"' "$ROUTER_OUT" 2>/dev/null && break
  kill -0 "$FIXPID" 2>/dev/null || { echo "router fixture exited early" >&2; exit 1; }
  sleep 0.2
done
PORT="$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['port'])" "$ROUTER_OUT")"
run_probe_expect router PASS "$OUT/probe-router.json" "$PORT"
printf 'unavailable\n' >&3; sleep 0.3
run_probe_expect router FAIL "$OUT/probe-router-fail.json" "$PORT"
printf 'ready\n' >&3; sleep 0.3
run_probe_expect router PASS "$OUT/probe-router-recovered.json" "$PORT"
cleanup_fixture
trap 'rm -rf "$WORK"' EXIT
echo "   router lose/recover: FAIL then PASS recorded"

# --- step 5: adapter + oracle scenarios ---------------------------------------
echo "== [5/9] adapter scenarios"
write_suite() { # scenario, core_dir, mutation_patch_or_empty, label
  local args=(--scenario "$1" --primitives "$PRIMITIVES" --core "$2" --head "$HEAD_SHA" \
              --mapping-file "$SCRATCH/evidence/core1-wal-fence/CORE1-MAPPING.md" \
              --table "$TESTED_TABLE" --out "$WORK/suite-$1-${4:-base}.json")
  [ -n "${3:-}" ] && args+=(--mutation "$3")
  python3 "$HERE/write-suite.py" "${args[@]}" > /dev/null
  echo "$WORK/suite-$1-${4:-base}.json"
}
expected_status() {
  case "$1" in
    normal-success|fixed|before-wal|stale-generation) echo "TRACE_CONFORMANT" ;;
    after-wal|lost-ack) echo "UNKNOWN" ;;
  esac
}
: > "$OUT/scenario-results.tsv"
for scenario in normal-success fixed before-wal after-wal lost-ack stale-generation; do
  suite="$(write_suite "$scenario" "$SCRATCH" "" baseline)"
  set +e
  python3 "$PRIMITIVES/tools/project_adapter.py" run "$suite" \
    --output "$OUT/adapter-$scenario.json" > /dev/null 2>"$OUT/adapter-$scenario.stderr"
  rc=$?
  set -e
  status="$(python3 -c "import json;print(json.load(open('$OUT/adapter-$scenario.json'))['status'])")"
  want="$(expected_status "$scenario")"
  want_rc=0; [ "$want" = "UNKNOWN" ] && want_rc=1
  { [ "$status" = "$want" ] && [ "$rc" = "$want_rc" ]; } \
    || { echo "scenario $scenario: got $status/rc=$rc, want $want/rc=$want_rc" >&2; exit 1; }
  printf '%s\t%s\t%s\n' "$scenario" "$status" "$rc" >> "$OUT/scenario-results.tsv"
  echo "   $scenario: $status (rc=$rc)"
done

# --- step 6: mutations (exact drift, restore, rerun on the restored copy) ----
echo "== [6/9] mutation negative controls"
MUTATIONS=("dropped-wal|fixed" "post-wal-router|lost-ack" "stale-generation|stale-generation")
for entry in "${MUTATIONS[@]}"; do
  IFS='|' read -r patch_name scenario <<<"$entry"
  mscratch="$WORK/mut-$patch_name"
  rm -rf "$mscratch"; mkdir -p "$mscratch"
  git -C "$CORE_REPO" archive "$HEAD_SHA" | tar -x -C "$mscratch"
  patch_src="$PRIMITIVES/docs/evidence-graph-fixtures/core/batch4_mutations/$patch_name.patch"
  patch_sha="$(python3 -c "import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())" "$patch_src")"
  touched=()
  while read -r _a _d path; do touched+=("$path"); done < <(git apply --numstat "$patch_src")
  [ "${#touched[@]}" -gt 0 ] || { echo "patch $patch_name declares no paths" >&2; exit 1; }
  before_file="$WORK/$patch_name.before.tsv"; applied_file="$WORK/$patch_name.applied.tsv"; restored_file="$WORK/$patch_name.restored.tsv"
  : > "$before_file"
  for f in "${touched[@]}"; do
    if [ -f "$mscratch/$f" ]; then printf '%s\t%s\n' "$f" "$(shasum -a 256 "$mscratch/$f" | cut -d' ' -f1)" >> "$before_file"
    else printf '%s\tMISSING\n' "$f" >> "$before_file"; fi
  done
  (cd "$mscratch" && git apply "$patch_src")
  : > "$applied_file"
  while IFS=$'\t' read -r f before; do
    if [ -f "$mscratch/$f" ]; then sha="$(shasum -a 256 "$mscratch/$f" | cut -d' ' -f1)"; else sha="MISSING"; fi
    printf '%s\t%s\n' "$f" "$sha" >> "$applied_file"
    [ "$sha" != "$before" ] || { echo "patch $patch_name did not change $f" >&2; exit 1; }
  done < "$before_file"
  suite="$(write_suite "$scenario" "$mscratch" "$patch_src" "$patch_name")"
  set +e
  python3 "$PRIMITIVES/tools/project_adapter.py" run "$suite" \
    --output "$OUT/mutation-$patch_name.json" > /dev/null 2>&1
  mutated_rc=$?
  set -e
  mutated_status="$(python3 -c "import json;print(json.load(open('$OUT/mutation-$patch_name.json'))['status'])")"
  [ "$mutated_status" = "TRACE_DRIFTED" ] && [ "$mutated_rc" = "1" ] \
    || { echo "mutation $patch_name must yield TRACE_DRIFTED/rc=1, got $mutated_status/$mutated_rc" >&2; exit 1; }
  baseline_status="$(awk -F'\t' -v s="$scenario" '$1==s{print $2}' "$OUT/scenario-results.tsv")"
  baseline_rc="$(awk -F'\t' -v s="$scenario" '$1==s{print $3}' "$OUT/scenario-results.tsv")"
  (cd "$mscratch" && git apply -R "$patch_src")
  : > "$restored_file"
  while IFS=$'\t' read -r f before; do
    if [ -f "$mscratch/$f" ]; then sha="$(shasum -a 256 "$mscratch/$f" | cut -d' ' -f1)"; else sha="MISSING"; fi
    printf '%s\t%s\n' "$f" "$sha" >> "$restored_file"
    [ "$sha" = "$before" ] || { echo "restore mismatch for $f after $patch_name" >&2; exit 1; }
  done < "$before_file"
  suite_restored="$(write_suite "$scenario" "$mscratch" "" "$patch_name-restored")"
  set +e
  python3 "$PRIMITIVES/tools/project_adapter.py" run "$suite_restored" \
    --output "$OUT/mutation-$patch_name-restored.json" > /dev/null 2>&1
  restored_rc=$?
  set -e
  restored_status="$(python3 -c "import json;print(json.load(open('$OUT/mutation-$patch_name-restored.json'))['status'])")"
  [ "$restored_status" = "$baseline_status" ] && [ "$restored_rc" = "$baseline_rc" ] \
    || { echo "restored $patch_name run is $restored_status/rc=$restored_rc, baseline $baseline_status/rc=$baseline_rc" >&2; exit 1; }
  python3 - "$OUT" "$patch_name" "$scenario" "$patch_sha" "$mscratch" "$HEAD_SHA" \
    "$before_file" "$applied_file" "$restored_file" \
    "$baseline_status" "$baseline_rc" "$mutated_status" "$mutated_rc" "$restored_status" "$restored_rc" <<'PY'
import hashlib, json, sys
from pathlib import Path
(out, name, scenario, patch_sha, copy_dir, head, before_f, applied_f, restored_f,
 base_s, base_rc, mut_s, mut_rc, res_s, res_rc) = sys.argv[1:16]
def rows(path):
    return {line.split("\t")[0]: line.split("\t")[1] for line in Path(path).read_text().splitlines()}
before, applied, restored = rows(before_f), rows(applied_f), rows(restored_f)
out = Path(out)
def receipt(name):
    path = out / name
    return {"file": name, "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
record = {
    "schema": "core1-mutation-record/v3", "mutation": name, "scenario": scenario,
    "run_id": out.name, "tested_revision": head,
    "copy": {"id": Path(copy_dir).name, "patch_path": f"{name}.patch"},
    "patch": {"sha256": patch_sha},
    "touched_paths": {path: {"before": before[path], "applied": applied.get(path),
                             "restored": restored.get(path)} for path in before},
    "runs": {
        "baseline": {"status": base_s, "exit_code": int(base_rc),
                     "receipt": receipt(f"adapter-{scenario}.json")},
        "mutated": {"status": mut_s, "exit_code": int(mut_rc),
                    "receipt": receipt(f"mutation-{name}.json")},
        "restored": {"status": res_s, "exit_code": int(res_rc),
                     "receipt": receipt(f"mutation-{name}-restored.json")},
    },
}
(out / f"mutation-record-{name}.json").write_text(json.dumps(record, indent=2) + "\n")
PY
  echo "   mutation $patch_name [$scenario]: baseline $baseline_status -> mutated $mutated_status (rc=$mutated_rc) -> restored $restored_status (rc=$restored_rc)"
done
if [ "$(python3 -c "import json;print(json.load(open('$OUT/mutation-post-wal-router-restored.json'))['status'])")" != "UNKNOWN" ]; then
  echo "restored lost-ack must stay UNKNOWN" >&2; exit 1
fi
echo "   restored lost-ack: UNKNOWN (semantics preserved)"

# --- step 7: positive controls ------------------------------------------------
echo "== [7/9] positive controls"
suite="$(write_suite fixed "$SCRATCH" "" positive)"
python3 "$PRIMITIVES/tools/project_adapter.py" run "$suite" \
  --output "$OUT/adapter-fixed-positive.json" > /dev/null 2>&1
echo "   fixed scenario positive control: TRACE_CONFORMANT"

# --- step 8: compile graph, run trace check against it -----------------------
echo "== [8/9] static graph + trace check"
mkdir -p "$SCRATCH/evidence/core1-wal-fence/receipts"
for f in probe-ledger probe-runtime probe-router; do cp "$OUT/$f.json" "$SCRATCH/evidence/core1-wal-fence/receipts/"; done
for f in adapter-fixed adapter-normal-success mutation-dropped-wal; do cp "$OUT/$f.json" "$SCRATCH/evidence/core1-wal-fence/receipts/"; done
python3 "$HERE/resolve-mapping.py" "$SCRATCH" "$HEAD_SHA" "$PRIMITIVES"
(cd "$SCRATCH" && python3 "$PRIMITIVES/tools/evidence_graph.py" build --project .) \
  > "$OUT/evidence-graph-static-build.json"
set +e
python3 "$HERE/trace-check.py" --receipt "$OUT/adapter-fixed.json" --primitives "$PRIMITIVES" \
  --graph "$SCRATCH/.evidence-graph/evidence-graph.json" --table "$TESTED_TABLE" \
  --out "$OUT/trace" --head "$HEAD_SHA" --primitives-pin "$PIN_COMMIT" \
  --mapping-anchor "$TESTED_ANCHOR" > "$OUT/trace-check-summary.json"
TRACE_RC=$?
set -e
[ "$TRACE_RC" = 0 ] || { echo "trace check FAILED" >&2; cat "$OUT/trace-check-summary.json" >&2; exit 1; }
python3 -c "import json;s=json.load(open('$OUT/trace-check-summary.json'));assert s['failed']==[],s;print('   trace:',s['results'])"

# --- step 9: execution receipts into the graph -------------------------------
echo "== [9/9] execution receipts + graph validate"
GRAPH_RECEIPTS="$OUT/artifacts"
mkdir -p "$GRAPH_RECEIPTS"
OBS_SOURCES="packages/workflow-execution/test/observation-cas/blocked-recovery.test.js,packages/workflow-execution/test/observation-cas/blocked-recovery-restart.test.js,packages/workflow-execution/test/observation-cas/blocked-refusal.test.js,packages/workflow-execution/test/observation-cas/ledger-identity.test.js,packages/workflow-execution/test/observation-cas/engine-races.test.js,packages/workflow-execution/test/observation-cas/planned-reconciliation.test.js,packages/workflow-execution/test/observation-cas/stale-guards.test.js"
python3 "$HERE/write-execution-receipts.py" --out "$GRAPH_RECEIPTS" \
  --mapping "$SCRATCH/evidence/core1-wal-fence/CORE1-MAPPING.md" --core-root "$SCRATCH" \
  --engine-tap "$OUT/focused-engine.tap" --engine-exit-code "$ENGINE_RC" \
  --observation-tap "$OUT/focused-observation-cas.tap" --observation-exit-code "$OBS_RC" \
  --observation-sources "$OBS_SOURCES" \
  --scenario-results "$OUT/scenario-results.tsv" --adapter-receipts-dir "$OUT" --adapter-exit-code 0 \
  --trace-summary "$OUT/trace-check-summary.json" --trace-receipt "$OUT/trace/trace-check-receipt.json" \
  --trace-exit-code "$TRACE_RC" --run-metadata "$OUT/run-metadata.json" \
  --node-version "$("$NODE_BIN" --version | tr -d 'v')" \
  --python-version "$(python3 -c 'import platform;print(platform.python_version())')" \
  > "$OUT/execution-receipts-summary.json"
cp "$GRAPH_RECEIPTS"/*.json "$SCRATCH/evidence/core1-wal-fence/receipts/"
cp "$OUT/trace/trace-check-receipt.json" "$SCRATCH/evidence/core1-wal-fence/receipts/"
python3 "$HERE/resolve-mapping.py" "$SCRATCH" "$HEAD_SHA" "$PRIMITIVES"
cp "$SCRATCH/evidence/core1-wal-fence/CORE1-MAPPING.md" "$OUT/resolved-CORE1-MAPPING.md"
(cd "$SCRATCH" && python3 "$PRIMITIVES/tools/evidence_graph.py" build --project .) \
  > "$OUT/evidence-graph-build.json"
cp "$SCRATCH/.evidence-graph/evidence-graph.json" "$OUT/evidence-graph.json"
(cd "$SCRATCH" && python3 "$PRIMITIVES/tools/evidence_graph.py" validate --project .) \
  > "$OUT/evidence-graph-validate.json" \
  || { echo "evidence graph validate FAILED" >&2
       python3 -c "import json;d=json.load(open('$OUT/evidence-graph-validate.json'));print(json.dumps(d.get('failure_codes'),indent=1))" >&2
       exit 1; }
(cd "$SCRATCH" && python3 "$PRIMITIVES/tools/evidence_graph.py" coverage --project .) \
  > "$OUT/evidence-graph-coverage.json"
python3 - "$OUT/evidence-graph-coverage.json" <<'PY'
import json, sys
cov = json.load(open(sys.argv[1]))
summary = cov.get("summary", {})
tests = summary.get("tests", {})
traces = summary.get("traces", {})
probes = summary.get("probes", {})
assert tests.get("covered", 0) >= 3, f"TEST evidence not consumed: {tests}"
assert traces.get("covered", 0) >= 1, f"TRACE evidence not consumed: {traces}"
assert probes.get("covered", 0) >= 3, f"PROBE evidence not consumed: {probes}"
print("   coverage: tests", tests.get("covered"), "/", tests.get("total"),
      "| traces", traces.get("covered"), "/", traces.get("total"),
      "| probes", probes.get("covered"), "/", probes.get("total"))
PY

# --- summary receipt ------------------------------------------------------------
python3 - "$OUT" "$HEAD_SHA" "$PIN_COMMIT" "$ARCHIVE_SHA" <<'PY'
import hashlib, json, sys
from datetime import datetime, timezone
from pathlib import Path
out, head, pin, archive = Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
files = sorted(p for p in out.rglob("*") if p.is_file())
meta = json.loads((out / "run-metadata.json").read_text())
meta.update({
    "schema": "core1-chain-receipt/v1",
    "tested_revision": head,
    "core_archive_sha256": archive,
    "primitives_pin": pin,
    "finished_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "receipts": {str(p.relative_to(out)): hashlib.sha256(p.read_bytes()).hexdigest()
                 for p in files},
    "command": "evidence/core1-wal-fence/run-chain.sh",
})
(out / "chain-receipt.json").write_text(json.dumps(meta, indent=2) + "\n")
print(json.dumps({"chain_receipt": str(out / "chain-receipt.json"),
                  "receipt_count": len(meta["receipts"]),
                  "tested_revision": head}, indent=1))
PY
echo "== CORE-1 chain COMPLETE"
