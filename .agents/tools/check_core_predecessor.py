"""Read-only, scope-limited Git check for AGENT_HISTORICAL_PREDECESSOR_V1.

Run the independently reviewed distribution, never code from the candidate.
Only fixed public GitHub refs are queried. No credentials or live checkout data.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
from importlib import import_module

import jsonschema
import yaml

CORE = "mayf3/dsh-agent-core"
SOURCE = "mayf3/agent-development-governance"
RULE = "AGENT_HISTORICAL_PREDECESSOR_V1"
OLD = "AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V1"
NEW = "AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V2"
BEFORE = "575782d712df9171a1d3e13398b846204a92b07a"
A = "b4ccc66b718467dc219c678180c4410a3ab9a8dbb28c576cd179a9ac09c72b1b"
R = "e3122eabdf424d6652e1422fd1d9cd8d475b3412dd51b172b9b4b5a9e2064c86"
V1, V2 = (f"docs/specs/{name}.md" for name in (OLD, NEW))
ADOPTION = ".agents/local/core-predecessor.json"
LOCK = ".agents/governance.lock.json"
CHECKER = ".agents/tools/check_core_predecessor.py"
SCHEMA = ".agents/schemas/spec-frontmatter.schema.json"
MAIN = "refs/heads/main"
HEX = re.compile("[0-9a-f]{40}")
ENV = dict(PATH="/usr/bin:/bin", HOME="/var/empty", GIT_TERMINAL_PROMPT="0",
           GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1", GIT_OPTIONAL_LOCKS="0",
           GIT_NO_REPLACE_OBJECTS="1", GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="https")


class Rejected(Exception):
    pass


def require(ok, code):
    if not ok:
        raise Rejected(code)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def git(repo, *args):
    return subprocess.run(["git", "--no-replace-objects", *args], cwd=repo, env=ENV,
                          check=True, capture_output=True, timeout=20).stdout


def advertised(repository, *refs):
    output = git("/", "-c", "http.followRedirects=false", "-c", "credential.helper=",
                 "ls-remote", "--refs", f"https://github.com/{repository}.git", *refs)
    return {ref: sha for sha, ref in (line.split() for line in output.decode().splitlines())}


def history(repo, parent, child):
    require(HEX.fullmatch(parent) and HEX.fullmatch(child), "FULL_PIN_REQUIRED")
    require(git(repo, "rev-parse", "--is-shallow-repository").strip() == b"false", "SHALLOW")
    grafts = git(repo, "rev-parse", "--path-format=absolute", "--git-path", "info/grafts")
    require(not Path(grafts.decode().strip()).exists(), "GRAFTED_HISTORY")
    git(repo, "merge-base", "--is-ancestor", parent, child)


def blob(repo, commit, path, optional=False):
    entry = git(repo, "ls-tree", "-z", commit, "--", path)
    if optional and not entry:
        return None
    match = re.fullmatch(rb"100644 blob ([a-f0-9]{40})\t" + re.escape(path.encode()) + b"\x00", entry)
    require(match, "MISSING_OR_NONREGULAR_FILE")
    return git(repo, "cat-file", "blob", match[1].decode())


def unique(items):
    result = {}
    for key, value in items:
        require(type(key) is str and key not in result, "AMBIGUOUS_KEY")
        result[key] = value
    return result


def decode(raw):
    return json.loads(raw, object_pairs_hook=unique)


class Header(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        return unique(self.construct_pairs(node, deep))

    def compose_node(self, parent, index):
        require(not self.check_event(yaml.AliasEvent), "AMBIGUOUS_ALIAS")
        return super().compose_node(parent, index)


def front(raw):
    header, end, body = raw.partition(b"\n---\n")
    require(header.startswith(b"---\n") and end and body.strip() and len(header) < 65536, "FRONTMATTER")
    doc = yaml.load(header[4:].decode(), Loader=Header)
    require(type(doc) is dict, "FRONTMATTER")
    return doc


def existing_tool(files, name):
    # Import only the independently installed, matching tools. Neither the candidate
    # checkout nor the caller's Python module search path supplies the validators.
    path = f".agents/tools/{name}.py"
    tools = Path(__file__).resolve().parent
    require((tools / (name + ".py")).read_bytes() == files[path], "VALIDATOR_DRIFT")
    sys.path.insert(0, str(tools))
    try:
        module = import_module(name)
        require(Path(module.__file__).resolve().parent == tools, "VALIDATOR_SOURCE")
        return module
    finally:
        sys.path.pop(0)


def adoption(target, source, base, report):
    lock = decode(blob(target, base, LOCK))
    require(set(lock) == {"schema_version", "distribution", "version", "source_repository", "source_commit",
                          "distribution_manifest_sha256", "files", "adoption"}, "LOCK_SHAPE")
    grant = lock["adoption"]
    require(grant["status"] == "accepted" and lock["source_repository"] == SOURCE
            and lock["schema_version"] == 1, "ADOPTION_REQUIRED")
    src = lock["source_commit"]
    history(source, src, advertised(SOURCE, MAIN)[MAIN])
    raw = blob(source, src, "distribution/manifest.json")
    manifest = decode(raw)
    report.update(source_commit=src, distribution_manifest_sha256=digest(raw))
    require(digest(raw) == lock["distribution_manifest_sha256"]
            and lock["distribution"] == manifest["distribution"] == "development-governance-v0"
            and lock["version"] == manifest["version"]
            and lock["files"] == manifest["files"],
            "MANIFEST_MISMATCH")
    proof = blob(target, base, ADOPTION)
    require(decode(proof) == dict(repository=CORE, rule=RULE, predecessor=OLD, successor=NEW,
            original_commit=BEFORE, original_sha256=A, retired_sha256=R, authority_level="governing_spec",
            source_commit=src, distribution_manifest_sha256=digest(raw),
            **{k: grant[k] for k in ("status", "accepted_by", "accepted_at")}), "ADOPTION_MISMATCH")
    report.update(adoption_sha256=digest(proof), lock_sha256=digest(blob(target, base, LOCK)))
    files = {}
    for item in manifest["files"]:
        path = item["path"]
        require(path.startswith(".agents/") and path not in files and ".." not in path, "MANIFEST_PATH")
        data = git(target, "cat-file", "blob", f"{base}:{path}")
        require(len(data) == item["size"] and digest(data) == item["sha256"], "DISTRIBUTION_MISMATCH")
        files[path] = data
    require(files[CHECKER] == Path(__file__).read_bytes() == blob(target, base, CHECKER), "CHECKER_DRIFT")
    errors = []
    existing_tool(files, "verify_governance").verify_adoption(grant, errors, True)
    require(not errors, "INVALID_ACCEPTANCE")
    return files


def check_other_headers(repo, base):
    # The candidate diff is confined to the two paths. Inspect the other
    # documents only for this edge, without revalidating unrelated old formats.
    names = git(repo, "ls-tree", "-r", "-z", "--name-only", base, "--", "docs/specs/").split(b"\0")
    for name in names:
        path = name.decode()
        if not path.endswith(".md") or path in (V1, V2):
            continue
        raw = blob(repo, base, path)
        head = raw.split(b"\n---\n", 1)[0]
        if not (OLD.encode() in head or NEW.encode() in head or re.search(rb"\\[uUx]", head)):
            continue
        doc = front(raw)
        require(doc.get("spec_id") not in (OLD, NEW)
                and doc.get("superseded_by") not in (OLD, NEW)
                and not {OLD, NEW}.intersection(doc.get("supersedes") or []), "CONFLICTING_EDGE")


def transition(old, after, prior, current, files):
    require(old in (A, R) and after in (A, R), "PREDECESSOR_BYTES")
    schema = jsonschema.Draft202012Validator(decode(files[SCHEMA]))
    require(current is not None, "MISSING_SUCCESSOR")
    first = None
    for pos, raw in enumerate((prior, current)):
        if raw is None:
            continue
        doc = front(raw)
        schema.validate(doc)
        require(doc["spec_id"] == NEW and doc["supersedes"] == [OLD]
                and doc["status"] in ("proposed", "accepted") and doc["governed_by"], "WRONG_SUCCESSOR")
        if pos == 0:
            first = doc
    if old == R:
        require(after == R and prior == current and doc["status"] == "accepted", "REACTIVATION")
        state = "history"
    else:
        require(first is None or first["status"] == "proposed", "ALREADY_ACTIVE")
        require((after, doc["status"]) in ((A, "proposed"), (R, "accepted")), "NOT_ATOMIC")
        state = "proposal" if after == A else "retirement"
    return first, doc, state


def structural(rows, files, state):
    # Raw records only. Discharge exactly the existing diagnostics for the
    # separately proven V1 identity, never a caller-selected ID or error subset.
    expected = []
    if state == "proposal":
        expected.extend(f"candidate[{OLD}].{field} is not an array" for field in ("governed_by", "supersedes"))
    if state != "history":
        expected.append(f"{OLD} was not a governing authority in base")
    errors = existing_tool(files, "validate_spec_transition").validate_transition(*rows)
    require(errors == expected, "UNEXPECTED_TRANSITION_RESULT")


def check(args, report):
    base, candidate = args.base, args.candidate
    require(HEX.fullmatch(base) and HEX.fullmatch(candidate) and args.pr > 0, "BAD_COORDINATE")
    head, merge = (f"refs/pull/{args.pr}/{ref}" for ref in ("head", "merge"))
    refs = advertised(CORE, MAIN, head, merge)
    require(base == refs[MAIN] and candidate in (refs[head], refs.get(merge)), "UNTRUSTED_COORDINATE")
    target = args.target
    history(target, BEFORE, base)
    history(target, base, candidate)
    if candidate != refs[head]:
        parents = git(target, "show", "-s", "--format=%P", candidate).decode().split()
        require(parents == [base, refs[head]], "STALE_MERGE")
    report.update(repository=CORE, base=base, candidate=candidate, pr=args.pr, head=refs[head],
                  original_commit=BEFORE, original_sha256=A)
    changed = git(target, "diff-tree", "-r", "--no-renames", "--name-only", "-z", base, candidate)
    require(set(changed.split(b"\0")) <= {V1.encode(), V2.encode(), b""}, "OUT_OF_SCOPE")
    files = adoption(target, args.source, base, report)
    original = blob(target, BEFORE, V1)
    require(digest(original) == A, "WRONG_ORIGINAL")
    old, after = (blob(target, rev, V1) for rev in (base, candidate))
    prior = blob(target, base, V2, optional=True)
    current = blob(target, candidate, V2)
    report.update(predecessor_base=digest(old), predecessor_candidate=digest(after),
                  successor_base=digest(prior) if prior else None, successor_candidate=digest(current))
    check_other_headers(target, base)
    first, doc, state = transition(digest(old), digest(after), prior, current, files)
    rows = ([front(old)] + ([first] if first else []), [front(after), doc])
    structural(rows, files, state)
    require(advertised(CORE, MAIN, head, merge) == refs, "REF_DRIFT")
    report.update(status="STRUCTURE_ONLY", transition=state)


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, "BAD_ARGUMENTS\n")


def main():
    parser = Arguments(prog="check_core_predecessor.py", description=__doc__)
    for name in ("target", "source"):
        parser.add_argument("--" + name, required=True, type=Path)
    parser.add_argument("--pr", required=True, type=int)
    parser.add_argument("--base", required=True)
    parser.add_argument("--candidate", required=True)
    args = parser.parse_args()
    report = {"status": "REJECTED", "rule": RULE}
    try:
        check(args, report)
    except Rejected as exc:
        report["reason"] = str(exc)
    except Exception as exc:
        report["reason"] = type(exc).__name__
    print(json.dumps(report, sort_keys=True))
    return int(report["status"] != "STRUCTURE_ONLY")


if __name__ == "__main__":
    sys.exit(main())
