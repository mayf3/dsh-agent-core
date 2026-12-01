"""Isolated code-only runtime closure and semantic negative controls."""
import hashlib
import re
import shutil
from pathlib import Path
from binding import extract

ROOTS = [
    "packages/agent-router/src/operator-exact-generation-recovery.js",
    "packages/agent-router/src/reconciliation/store.js",
    "packages/agent-router/src/process/agent-process.js",
]
MUTANTS = [
    ("operator_proof_removed", ROOTS[0],
     " || !hasSettledTerminationProof(snapshot)", "", "operator-no-proof"),
    ("store_proof_removed", "packages/agent-router/src/reconciliation/state-machine.js",
     "    if (!hasSettledTerminationProof(record)) return false\n", "", "store-clear-matrix"),
    ("generation_match_removed", ROOTS[0],
     " && record.processGeneration === generation", "", "operator-exact-generation"),
    ("committed_matcher_retention_removed", "packages/agent-router/src/process/event-correlation.js",
     "    if (this.recoveryReapCommittedHandle === execution.handle) return\n", "", "lifecycle-before-real-exit"),
    ("local_refusal_removed", "packages/agent-router/src/process/event-correlation.js",
     "    if (cleared === false\n        && this.store.getTurnReconciliation?.(handle)?.snapshot?.fenceState !== 'cleared') return false\n",
     "", "release-refusal-result"),
    ("parsed_outcome_priority_removed", "packages/agent-router/src/process/spawn.js",
     "if (execution.terminalEvent !== null)", "if (false)", "lifecycle-after-real-exit"),
]

def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()

def materialize(root, destination, roots=None):
    pending, copied = list(ROOTS if roots is None else roots), {}
    while pending:
        relative = pending.pop()
        if relative in copied:
            continue
        path = (root / relative).resolve()
        if not path.is_relative_to(root.resolve()) or not relative.startswith("packages/"):
            raise ValueError("runtime dependency escaped repository packages")
        data = path.read_bytes()
        text = data.decode("utf-8")
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        copied[relative] = hashlib.sha256(data).hexdigest()
        if path.suffix not in {".js", ".mjs", ".cjs"}:
            continue
        for spec in re.findall(r"(?:from\s+|import\s*\(\s*|import\s+)[\"']([^\"']+)[\"']", text):
            if spec.startswith("."):
                imported = (path.parent / spec).resolve()
                if not imported.is_file():
                    raise ValueError("missing local module " + str(imported))
                pending.append(str(imported.relative_to(root.resolve())))
    (destination / "package.json").write_text('{"type":"module"}\n')
    return copied

def mutations(baseline, parent):
    for name, relative, old, new, expected in MUTANTS:
        target = parent / name
        shutil.copytree(baseline, target)
        path = target / relative
        source = path.read_text()
        if source.count(old) != 1:
            raise ValueError("negative control preimage mismatch: " + name)
        path.write_text(source.replace(old, new))
        yield name, target, relative, expected
    name = "settle_once_removed"
    target = parent / name
    shutil.copytree(baseline, target)
    relative = "packages/agent-router/src/reconciliation/state-machine.js"
    path = target / relative
    source = path.read_text()
    f = extract(source, "settleLate")
    before = f["source"]
    old = "if (record.state === 'settled')"
    if before.count(old) != 1:
        raise ValueError("settle-once negative control preimage mismatch")
    path.write_text(source[:f["start"]] + before.replace(old, "if (false)") + source[f["end"]:])
    yield name, target, relative, "settle-once-rejects-second-winner"

def lean_code(source):
    """Remove nested Lean comments and quoted literals before forbidden tokens."""
    out, index, depth = [], 0, 0
    while index < len(source):
        if source.startswith("/-", index):
            depth += 1
            index += 2
        elif depth and source.startswith("-/", index):
            depth -= 1
            index += 2
        elif depth:
            index += 1
        elif source.startswith("--", index):
            end = source.find("\n", index)
            index = len(source) if end < 0 else end
            out.append("\n")
        elif source[index] == '"':
            index += 1
            while index < len(source):
                if source[index] == "\\":
                    index += 2
                elif source[index] == '"':
                    index += 1
                    break
                else:
                    index += 1
            out.append('""')
        else:
            out.append(source[index])
            index += 1
    if depth:
        raise ValueError("unterminated Lean comment")
    return "".join(out)
