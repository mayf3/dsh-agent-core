"""Standalone fixed-B source tests and formal model. No deployment or service contact."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sys
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
B = "372d5896d130812ec265e7097b62c63f55d4c536"
ARCHIVED = "04e07015513e49334b87c479caac5664f4bd4d99"
PKG = "packages/workflow-execution/"
TEST = PKG + "test/core1-engine-dispatch.test.js"
EV = "evidence/core1-wal-fence/"
HIST = EV + "receipts-local/"


def require(ok, msg):
    if not ok:
        raise ValueError(msg)


def command(argv, cwd, env=None):
    p = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, timeout=120)
    if p.returncode:
        raise RuntimeError(f"{argv} exited {p.returncode}: " + (p.stdout+p.stderr).decode(errors="replace")[-2800:])
    return p.stdout


def git(*args):
    return command(["git", "--no-replace-objects", *args], ROOT)


def blob(path):
    key = git("rev-parse", "--verify", B+":"+path).decode().strip()
    data = git("cat-file", "blob", key)
    require(hashlib.sha1(f"blob {len(data)}\0".encode()+data).hexdigest()==key, path)
    return data


def engine(work):
    srcs = git("ls-tree","-r","--name-only",B,"--",PKG+"src").decode().splitlines()
    for path in [*srcs,PKG+"package.json",TEST,
                 "packages/scheduler/package.json","packages/scheduler/src/store/lock.js"]:
        target = work / path
        target.parent.mkdir(parents=True,exist_ok=True)
        target.write_bytes(blob(path))
    safe_env = {"PATH": os.environ["PATH"], "TMPDIR": str(work)}
    candidates = [os.environ["RESPONSIBILITY_NODE"]] if "RESPONSIBILITY_NODE" in os.environ else [
        shutil.which("node"), "/usr/local/bin/node"]
    node = next((p for p in candidates if p and Path(p).is_file() and
                 command([p,"--version"],work,safe_env).strip()==b"v25.6.1"),None)
    require(node, "Set RESPONSIBILITY_NODE to Node v25.6.1")
    tap = command([node,"--test","--test-reporter=tap",TEST],work,safe_env).decode()
    require(re.search(r"^# pass 3$",tap,re.M) and re.search(r"^# fail 0$",tap,re.M),tap)
    names = re.findall(r"^ok \d+ - (CORE-1 engine: .+)$",tap,re.M)
    return names, inbox_crashes(work, node, safe_env)


def inbox_crashes(work, node, env):
    test_source = (work/TEST).read_text()
    anchor = "test('CORE-1 engine: WAL fence is durable before Router"
    require(test_source.count(anchor)==1,"unknown B test helper boundary")
    harness = (work/TEST).with_name("responsibility-fixture.mjs")
    harness.write_text(test_source.split(anchor)[0] + (HERE/"sender_fixture.mjs").read_text())
    consumer = HERE/"consumer_fixture.py"
    results = {}
    for mode in ("before-commit","after-commit","ack-control"):
        case = work/mode
        case.mkdir()
        sender = subprocess.run([node,harness,mode,case,sys.executable,consumer],
                                cwd=work,env=env,capture_output=True,timeout=60)
        expected_exit = 0 if mode=="ack-control" else -signal.SIGKILL
        require(sender.returncode==expected_exit, f"{mode}: sender exit {sender.returncode}, {sender.stderr!r}")
        envelope = json.loads((case/"envelope.json").read_bytes())
        ledger = [json.loads(l) for l in (case/"attempts.jsonl").read_bytes().splitlines()]
        kinds = [e["kind"] for e in ledger]
        allowed = ["attempt_planned","delivery_started"] + (["run_delivered"] if mode=="ack-control" else [])
        require(kinds==allowed, mode+" sender WAL")
        boundary = [json.loads(l) for l in (case/"boundary.jsonl").read_bytes().splitlines()]
        require(all(r["requestId"]==envelope["requestId"] for r in boundary),mode+" boundary identity")
        events = [r["event"] for r in boundary]
        require(all(e in ("invoke","custody_ack_return") for e in events),mode+" boundary event")
        require(kinds.count("delivery_started")==1 and ledger[1]["nodeVisitId"]==envelope["nodeVisitId"],
                mode+" WAL identity")
        plan = ledger[0]
        for field in ["workflowInstanceId","nodeVisitId","dispatchIntentId","ownerPrincipalId","attemptId"]:
            require(envelope[field]==plan[field],mode+" "+field)
        require(envelope["attemptId"]==envelope["requestId"] and envelope["generation"]==1 and
                envelope["recipient"]=="agt_target-agent" and
                re.fullmatch(r"[a-f0-9]{64}",envelope["payloadSha256"]),mode+" key")
        def read():
            return json.loads(command([sys.executable,consumer,"read",case],work,env))
        rows = read()
        require(all(row==envelope for row in rows),mode+" inbox identity")
        vector = dict(wal="delivery_started" in kinds, sends=events.count("invoke"), commits=len(rows),
                      ack="custody_ack_return" in events)
        if mode=="ack-control":
            require(vector==dict(wal=True,sends=1,commits=1,ack=True) and events==["invoke","custody_ack_return"],
                    "control must observe a real same-key fixture ACK return")
        stable = (case/"attempts.jsonl").read_bytes()
        probe_duplicate = mode=="after-commit"
        if probe_duplicate:
            command([sys.executable,consumer,"duplicate",case],work,env)
            require(read()==[envelope],mode+" duplicate inbox observation")
            conflict = subprocess.run([sys.executable,consumer,"conflict",case],cwd=work,env=env,capture_output=True)
            require(conflict.returncode==1 and b"conflicting recipient or payload" in conflict.stderr and
                    read()==[envelope],mode+" conflicting payload rejected")
        require((case/"attempts.jsonl").read_bytes()==stable,mode+" sender ledger changed")
        results[mode] = {"sender_events":kinds,"transport_boundary_calls":vector["sends"],
                         "same_key_rows_on_reopen":len(rows),"consumer_duplicate_rechecked":probe_duplicate,
                         "conflicting_payload_rejected":probe_duplicate,"vector":list(vector.values()),
                         "consumer_and_sender_exit":"normal" if sender.returncode==0 else "SIGKILL",
                         "ack_returned":vector["ack"]}
    return results


def history():
    expected = {
        "before-wal":("TRACE_CONFORMANT", [False,False,False,True],[0,0,0,1],"runDelivered"),
        "after-wal":("UNKNOWN",[False,True,True,True,True,True],[0,0,0,0,0,0],"needsReview"),
        "lost-ack":("UNKNOWN",[False,True,True,True,True,True],[0,1,1,1,1,1],"needsReview"),
        "normal-success":("TRACE_CONFORMANT",[True,True],[0,1],"runDelivered"),
    }
    receipts = {}
    for name,(status,flags,calls,end) in expected.items():
        r = json.loads(blob(HIST+"adapter-"+name+".json"))
        require(r["input"]["environment_profile"]["core_source"]==ARCHIVED,name)
        ident = r["initial"]["abstract"]["identity"]
        snapshots = [s["snapshot"] for s in r["steps"]]
        require(r["status"]==status and [s["abstract"]["deliveryStarted"] for s in snapshots]==flags,name)
        require(all(s["abstract"]["identity"]==ident for s in snapshots),name+" identity drift")
        require([len(s["concrete"]["routerRequests"]) for s in snapshots]==calls,name+" requests")
        require(snapshots[-1]["abstract"]["phase"]==end,name+" final phase")
        receipts[name] = {"verdict":status,"router_requests":calls,"final_phase":end}
    trace = [json.loads(line) for line in blob(HIST+"trace/conformant-normalized.jsonl").splitlines()]
    require(all(r["code_revision"]==ARCHIVED for r in trace),"historical trace source")
    require([r["event"] for r in trace]==["resolution_blocked","delivery_started","run_delivered","reconciled"],"trace")
    require(all(b["causal_parent_ids"] == [a["event_id"]] and a["to_observed"]==b["from_observed"]
                for a,b in zip(trace,trace[1:])),"historical trace continuity")
    return receipts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="verify the stable recorded output")
    args = parser.parse_args()
    lean = [os.environ["LEAN_419"]] if os.environ.get("LEAN_419") else ["lean","+leanprover/lean4:v4.19.0"]
    model = HERE/"Responsibility.lean"
    with tempfile.TemporaryDirectory(prefix="responsibility-core1-") as tmp:
        work = Path(tmp)
        require(b"version 4.19.0," in command(lean+["--version"],work),"Lean version")
        out = command(lean+[str(model)],work).decode()
        inventory = set(re.findall(r"^theorem (\w+)",model.read_text(),re.M))
        pattern = r"^'Responsibility\.(\w+)' (?:does not depend on any axioms|depends on axioms: \[([^\]]+)\])$"
        declared = re.findall(pattern,out,re.M)
        audit = {name:set(axioms.split(", ")) if axioms else set() for name,axioms in declared}
        require(inventory and inventory==set(audit) and len(declared)==len(inventory),out)
        require(all(names <= {"propext","Quot.sound"} for names in audit.values()),out)
        print(out,end="")
        vectors = [(name,json.loads(raw)) for name,raw in re.findall(r"^VECTOR ([a-z-]+) (\[.*\])$",out,re.M)]
        require(len(vectors)==2 and set(dict(vectors))=={"before-commit","after-commit"},"Lean vectors missing")
        tests, inbox = engine(work)
        for mode,predicted in vectors:
            observed = inbox[mode]["vector"]
            require([type(x) for x in predicted]==[bool,int,int,bool] and observed==predicted,
                    f"{mode}: Lean {predicted} disagrees with ledger/transport/inbox {observed}")
        require(len(tests)==3,tests)
    old = history()
    require("NOT_RUN" in blob(EV+"CORE1-ACCEPTANCE.md").decode(),"product AC scope")
    result = {"model":"research protocol, not deployed","coordinate":B,"kernel_theorems":len(inventory),
                      "model_sha256":hashlib.sha256(model.read_bytes()).hexdigest(),
                      "axioms":[line for line in out.splitlines() if line.startswith("'Responsibility.")],
                      "lean_witness_vectors":dict(vectors),"vector_order":["WAL","sends","commits","ACK"],
                      "node":"v25.6.1","engine_tests":tests,"archive_coordinate":ARCHIVED,
                      "archive_scenarios":old,"archive_causal_trace_events":4,
                      "keyed_consumer_fixture":inbox,
                      "consumer_and_authenticated_ack":"SQLite synthetic peer, protocol proofs conditional on external authority",
                      "fixture_sha256":{p:hashlib.sha256((HERE/p).read_bytes()).hexdigest()
                                         for p in ("sender_fixture.mjs","consumer_fixture.py")},
                      "original_product_AC":"NOT_RUN"}
    if args.check:
        require(json.loads((HERE/"verification.json").read_text())==result,"stable receipt differs")
    print(json.dumps(result,ensure_ascii=False,indent=2))


if __name__=="__main__":
    main()
