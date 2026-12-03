"""Replay a CORE-1 theorem binding using the pinned consumer and upstream verifier."""

import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
CORE = HERE.parents[3]
B = "372d5896d130812ec265e7097b62c63f55d4c536"
PIN = "4c96b8c3e1d9494941d1737d4f86106d1037377b"
MODEL_FILE = "domains/agent-workflow/lean/AgentWorkflow/ExecutionRecovery.lean"
SYMBOL = "AgentWorkflow.ExecutionRecovery.begin_delivery_requires_clear_fence"
BASE = Path("evidence/core1-wal-fence")
MAPPING = BASE / "CORE1-MAPPING.md"
PROOF_FILE = "evidence/core1-wal-fence/receipts/new-kernel-receipt.json"
MODEL_ID = "RESEARCH.MODEL.EXECUTION-RECOVERY"
THM_ID = "RESEARCH.THM.BEGIN-DELIVERY-CLEAR"
PROP_ID = "RESEARCH.PROP.BEGIN-DELIVERY-CLEAR"
LEAN_ID = "RESEARCH.LEAN.EVALUATED-DOMAIN"
OLD_THM = "CORE1.THEMES.EXECUTION-RECOVERY"
OLD_LEAN = "CORE1.LEAN.DECISION-TABLE"
TAG = re.compile(r"<!--\s*@evidence-(node|link)\s+(.+?)\s*-->")


def require(value, message):
    if not value:
        raise ValueError(message)


def command(args, cwd, env=None):
    result = subprocess.run(args, cwd=cwd, env=env, capture_output=True)
    if result.returncode:
        raise RuntimeError(f"{args} exited {result.returncode}\n" +
                           (result.stdout + result.stderr).decode(errors="replace")[-3500:])
    return result.stdout


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def read(path):
    return json.loads(path.read_bytes())


def pretty(data):
    return (json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode()


def revision(path):
    return command(["git", "rev-parse", "HEAD"], path).decode().strip()


def checkout(source, rev, dest):
    command(["git", "clone", "--quiet", "--shared", "--no-checkout", source.resolve(), dest], dest.parent)
    command(["git", "checkout", "--quiet", "--detach", rev], dest)
    require(revision(dest) == rev, f"Wrong checkout: {dest.name}")


def run_inputs(tmp, upstream):
    core, primitives = tmp / "core", tmp / "primitives"
    checkout(CORE, B, core)
    checkout(upstream, PIN, primitives)
    require(read(core / BASE / "primitives-pin.json")["primitives_commit"] == PIN,
            "Consumer does not pin this upstream")
    env = dict(os.environ, ELAN_TOOLCHAIN="leanprover/lean4:v4.19.0")
    lean = Path(command(["elan", "which", "lean"], primitives, env).decode().strip())
    command([sys.executable, "tools/verify_lean.py", "--domain", "agent-workflow",
             "--bin-dir", lean.parent, "--output", tmp / "fresh-lean.json"], primitives, env)
    chain_env = dict(os.environ, CORE1_REPO=str(core), CORE1_PRIMITIVES_DIR=str(primitives),
                     CORE1_OUT=str(tmp / "chain"), PYTHONOPTIMIZE="")
    command(["bash", str(BASE / "run-chain.sh")], core, chain_env)


def restore_evaluated_graph(tmp):
    core, chain, root = tmp / "core", tmp / "chain", tmp / "evaluated"
    shutil.copytree(core, root, symlinks=True, ignore=shutil.ignore_patterns(".git"))
    shutil.copyfile(chain / "resolved-CORE1-MAPPING.md", root / MAPPING)
    dest = root / BASE / "receipts"
    dest.mkdir(exist_ok=True)
    for p in (chain / "artifacts").glob("*.json"):
        shutil.copyfile(p, dest / p.name)
    for name in ("probe-ledger", "probe-runtime", "probe-router", "adapter-fixed",
                 "adapter-normal-success", "mutation-dropped-wal"):
        shutil.copyfile(chain / (name + ".json"), dest / (name + ".json"))
    shutil.copyfile(chain / "trace/trace-check-receipt.json", dest / "trace-check-receipt.json")
    shutil.copyfile(tmp / "primitives/lean-verification.json", dest / "primitives-lean-verification.json")
    return root


def graph(root, compiler):
    result = subprocess.run([sys.executable, compiler, "validate", "--project", root],
                            capture_output=True, cwd=root)
    if result.returncode not in (0, 1):
        raise RuntimeError(result.stderr.decode(errors="replace"))
    validation = json.loads(result.stdout)
    coverage = read(root / ".evidence-graph/coverage-report.json")
    return result.returncode, validation, coverage


def counts(summary):
    return {key: [row["covered"], row["total"]] for key, row in summary.items()}


def directive(kind, data):
    return f"<!-- @evidence-{kind} {json.dumps(data, ensure_ascii=False)} -->"


def edge(source, target, relation):
    return directive("link", {"from": source, "to": target, "relation": relation})


def overlay(original, source, receipt, case):
    # Keep the consumer-facing model, its tests, its mappings and its probes intact.
    def keep(match):
        kind, data = match[1], json.loads(match[2])
        if data.get("id") in (OLD_THM, OLD_LEAN) or data.get("from") == OLD_LEAN:
            return ""
        return match[0]

    text = TAG.sub(keep, original)
    actual_sha, proof_sha = sha(source), sha(receipt)
    rev = B if case == "coherent_revision_relabel" else PIN
    base = {"path": MODEL_FILE, "revision": rev, "sha256": actual_sha}
    thm = {**base, "symbol": SYMBOL}
    if case == "absent_symbol":
        thm["symbol"] += "_missing"
    elif case == "different_audited_theorem":
        thm["symbol"] = "AgentWorkflow.ExecutionRecovery.step_preserves_identity"
    elif case == "wrong_digest":
        thm["sha256"] = "0" * 64
    elif case == "wrong_revision":
        thm["revision"] = B
    proof = {"path": PROOF_FILE, "sha256": proof_sha, "revision": rev}
    bindings = {key: {"sha256": coord["sha256"], "revision": coord["revision"]}
                for key, coord in [(MODEL_ID, base), (THM_ID, thm)]}
    additions = [
        directive("node", {"id": MODEL_ID, "kind": "MODEL", "coordinate": base}),
        directive("node", {"id": PROP_ID, "kind": "PROP", "coordinate": {**base, "line": 95},
                           "description": "Every modeled beginDelivery requires a previously clear fence."}),
        directive("node", {"id": THM_ID, "kind": "THM", "coordinate": thm}),
        directive("node", {"id": LEAN_ID, "kind": "LEAN", "evidence_state": "PASS",
                           "coordinate": proof, "bindings": bindings}),
        edge("CORE1.REQ.WAL", MODEL_ID, "demands_by"), edge(MODEL_ID, PROP_ID, "defines"),
        edge(LEAN_ID, THM_ID, "derived_from"),
        edge(LEAN_ID, MODEL_ID, "derived_from")]
    if case != "missing_property_link":
        additions.append(edge(PROP_ID, THM_ID, "proven_by"))
    # Native multi-source descriptors are materialized from the generating checkouts.
    materials = {"schema_version": "evidence-sources/v1", "files": {
        MODEL_FILE: base, PROOF_FILE: proof}}
    return text + "\n" + "\n".join(additions) + "\n", materials


def exercise(tmp):
    core, prim, chain = tmp / "core", tmp / "primitives", tmp / "chain"
    require(revision(prim) == PIN and revision(core) == B, "Revisions changed")
    native_receipt = (tmp / "fresh-lean.json").read_bytes()
    kernel = json.loads(native_receipt)
    require(kernel["status"] == "PASS_CONDITIONAL_MODEL_PROOFS" and
            kernel["selection"] == "agent-workflow" and kernel["input_hashes_match_before_after"],
            "Fresh verifier did not pass in selected scope")
    for name, digest in kernel["source_sha256"].items():
        require(sha(command(["git", "show", f"{PIN}:{name}"], prim)) == digest,
                f"Executed input differs from selected Git object: {name}")
    recorded_chain = read(chain / "chain-receipt.json")
    require(recorded_chain["tested_revision"] == B and recorded_chain["primitives_pin"] == PIN,
            "Chain records different revisions")
    for name, digest in recorded_chain["receipts"].items():
        require(sha((chain / name).read_bytes()) == digest, f"Modified chain artifact: {name}")
    root = restore_evaluated_graph(tmp)
    compiler = prim / "tools/evidence_graph.py"
    code, _, original_coverage = graph(root, compiler)
    baseline = counts(original_coverage["summary"])
    require(code == 0 and baseline == counts(read(chain / "evidence-graph-coverage.json")["summary"]),
            "Restored graph coverage does not match the fresh full chain")
    require(baseline["theorems"] == [0, 1] and baseline["acceptance"] == [0, 3],
            "Unexpected baseline")
    template = (root / MAPPING).read_text()
    source = command(["git", "show", f"{PIN}:{MODEL_FILE}"], prim)
    dest = root / MODEL_FILE
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(source)
    reports = {}
    for case in ("bound", "absent_symbol", "wrong_digest", "wrong_revision",
                 "different_audited_theorem", "coherent_revision_relabel", "missing_property_link",
                 "missing_compiled_theorem"):
        proof_payload = native_receipt
        if case == "missing_compiled_theorem":
            altered = json.loads(native_receipt)
            del altered["compiled_declarations"][SYMBOL]
            proof_payload = pretty(altered)
        (root / PROOF_FILE).write_bytes(proof_payload)
        text, metadata = overlay(template, source, proof_payload, case)
        (root / MAPPING).write_text(text)
        (root / "fixture-sources.json").write_bytes(pretty(metadata))
        rc, validate, coverage = graph(root, compiler)
        native = counts(coverage["summary"])
        # The graph authenticates an audited symbol and internally consistent revisions.
        # Requirement-to-symbol selection and actual Git execution revision need an external anchor.
        evaluated = read(root / ".evidence-graph/evidence-graph.json")
        by_id = {node["id"]: node for node in evaluated["nodes"]}
        links = {(link["from"], link["to"], link["relation"]) for link in evaluated["links"]}
        required_links = {("CORE1.REQ.WAL", MODEL_ID, "demands_by"),
                          (MODEL_ID, PROP_ID, "defines"), (PROP_ID, THM_ID, "proven_by"),
                          (LEAN_ID, THM_ID, "derived_from"), (LEAN_ID, MODEL_ID, "derived_from")}
        coord = by_id[THM_ID]["coordinate"]
        binding_errors = []
        if by_id[LEAN_ID]["resolved_coordinate"]["sha256"] != sha(native_receipt):
            binding_errors.append("FRESH_KERNEL_RECEIPT_MISMATCH")
        if not required_links.issubset(links):
            binding_errors.append("MISSING_REQUIREMENT_PROOF_PATH")
        if coord["path"] != MODEL_FILE:
            binding_errors.append("WRONG_MODEL_SOURCE")
        if coord["symbol"] != SYMBOL:
            binding_errors.append("REQUIREMENT_SYMBOL_MISMATCH")
        if coord["revision"] != revision(prim):
            binding_errors.append("UPSTREAM_GIT_REVISION_MISMATCH")
        if coord["sha256"] != sha(source):
            binding_errors.append("PINNED_SOURCE_HASH_MISMATCH")
        verified = rc == 0 and native["theorems"] == [1, 1] and not binding_errors
        require(verified == (case == "bound"), f"Unexpected combined result: {case}")
        consistent = case in ("bound", "different_audited_theorem", "coherent_revision_relabel",
                              "missing_property_link")
        require(native["theorems"] == [int(consistent), 1] and (rc == 0) == (consistent or case == "missing_compiled_theorem"),
                f"Unexpected native result: {case}")
        require(native["properties"] == [int(consistent and case != "missing_property_link"), 1],
                f"Unexpected native property coverage: {case}")
        require(all(native[key] == prior for key, prior in baseline.items()
                    if key not in ("proofs", "properties", "models", "theorems")),
                f"Unrelated coverage changed: {case}")
        reports[case] = {"native_validate_exit": rc, "theorems": native["theorems"],
                         "properties": native["properties"], "proofs": native["proofs"],
                         "kernel_evidence_status": by_id[LEAN_ID]["evidence_status"],
                         "kernel_gaps": by_id[LEAN_ID]["unverified_reasons"],
                         "acceptance": native["acceptance"],
                         "diagnostics": sorted({d["code"] for d in validate["diagnostics"]}),
                         "supplemental_binding_errors": binding_errors,
                         "requested_property_bound": verified}
    result = {"schema": "core1-research-consumer-proof/v1", "consumer": B, "primitives": PIN,
              "baseline_counts_covered_total": baseline, "fresh_chain_receipts": len(recorded_chain["receipts"]),
              "kernel_receipt": {"sha256": sha(native_receipt), "lean": kernel["lean_version"],
                                 "selection": kernel["selection"], "theorems_audited": kernel["theorems_audited"],
                                 "compiled_declarations_audited": kernel["compiled_declarations_audited"],
                                 "git_source_digests_checked": len(kernel["source_sha256"])},
              "requirement": "CORE1.REQ.WAL", "theorem": SYMBOL, "source": MODEL_FILE,
              "source_sha256": sha(source), "compiled_record": kernel["compiled_declarations"][SYMBOL],
              "experiments": reports}
    return result, native_receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--primitives", type=Path, default=CORE.parent / "primitives",
                        help="Local Git object store containing the pinned upstream revision")
    parser.add_argument("--record", action="store_true", help="Replace the two local evidence archives")
    args = parser.parse_args()
    require(not sys.flags.optimize, "Run with normal Python assertions for upstream tools")
    with tempfile.TemporaryDirectory(prefix="core1-consumer-proof-") as dirname:
        tmp = Path(dirname).resolve()
        run_inputs(tmp, args.primitives)
        outcome, raw = exercise(tmp)
    record, archive = HERE / "receipt.json", HERE / "lean-verification.json.gz"
    if args.record:
        record.write_bytes(pretty(outcome))
        archive.write_bytes(gzip.compress(raw, mtime=0))
    else:
        require(gzip.decompress(archive.read_bytes()) == raw,
                "Fresh receipt bytes differ from the archived receipt; compare toolchain and source coordinates")
        require(read(record) == outcome, "Normalized results differ from the research receipt")
    print(pretty(outcome).decode(), end="")


if __name__ == "__main__":
    main()
