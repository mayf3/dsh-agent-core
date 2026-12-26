"""Type-safe projection of frozen paired observations, with separate gate probes."""
from copy import deepcopy
from hashlib import sha256
import json
import re

GOOD = {"joint", "all-retries", "no-retry", "continuation", "continuation-fast",
        "transport", "continuation-transport"}
REFUSED = {"cutoff", "corrupt", "lost", "source-exit", "receiver-exit", "exhausted",
           "after-commit", "continuation-lost", "continuation-transport-lost", "transport-lost"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def observations(folder, pins):
    data = (folder / "retry-observations.ndjson").read_bytes()
    index = json.loads((folder / "retry-index.json").read_bytes())
    require(index["schema"] == "WTI1-RETRIES-ACCEPTANCE/1", "observation version")
    require(index["checksums"]["retry-observations.ndjson"] == sha256(data).hexdigest(), "observations")
    require(index["inputs"]["cvm"] == pins, "different measured builds")
    rows = []
    for i, pair in enumerate(zip(index["rows"], data.splitlines(keepends=True), strict=True), 1):
        item, raw = pair
        require(i == item["row"] and item["sha256"] == sha256(raw).hexdigest(), "unbound record")
        if item["series"] != "cvm":
            continue
        doc = json.loads(raw)
        case = doc["scenario"]
        require(doc["versions"] == pins["sources"] and not doc["live"] and doc["cleanup"] == "CLEAN",
                "wrong deployment")
        stop = "failure" in doc
        label = "STOPPED" if stop else "FULL" if case in GOOD else "NO_RECEIPT"
        require(item["scenario"] == case and item["verdict"] == label and item["accepted"] is (not stop)
                and doc["accepted"] is (not stop), "wrong classification")
        if stop:
            require(case == "corrupt" and "result" not in doc and
                    doc["failure"]["observation"]["replies"][-1] == "MISMATCH_TRANSITION", "early stop")
        else:
            require(doc["result"].get("coverage", doc["result"])["complete"] is (case in GOOD),
                    "reported conclusion disagrees with the fixed expectation")
        rows.append((i, label, doc))
    require(len(rows) == 18 and sum(label == "STOPPED" for _, label, _ in rows) == 1 and
            {d["scenario"] for _, label, d in rows if label != "STOPPED"} == GOOD | REFUSED, "case set")
    return rows


def nat(value):
    require(type(value) in (int, str) and re.fullmatch(r"0|[1-9][0-9]{0,18}", str(value)),
            "non-canonical ordinal")
    return int(value)


def claims(c):
    deltas = []
    for d, name, unit in zip(c["differences"], ["core", "harness", "svc"],
                             ["EVENT", "NATIVE_OBJECT", "PARTITION"], strict=True):
        require(d["sourceId"] == name and d["unit"] == unit, "unit mismatch")
        deltas.append(tuple(nat(d[k]) for k in ["expected", "observed", "members",
                                                "missing", "unexpected", "conflicting"]))
    return (c["requestedView"] == "FULL", c["profile"] == "PROTECTED", c["finality"] == "FINAL",
            c["denominatorKnown"] is True, c["structure"] == "VERIFIED", c["attribution"] == "EXACT",
            c["content"] == "VERIFIED", c["disclosure"] == "FULL", c["obligations"] == "SETTLED",
            len(c["gaps"]), *deltas, nat(c["members"]), nat(c["bytes"]),
            *(nat(c["accounting"][k]) for k in ["partitions", "objectGroups", "obligations"]))


def observation(d):
    # complete, report verdict, scenario name and accepted flag are not inputs.
    r, w, a = (d.get(key, {}) for key in ("result", "witness", "audit"))
    c = r.get("coverage")
    n = lambda key: nat(c.get(key, 0)) if c else 0
    digests = r.get("receipts", [])
    for receipt in digests:
        require(re.fullmatch("[0-9a-f]{64}", receipt), "receipt type")
    # Equality classes preserve duplicates. No digest or string is sent to Lean.
    ids = [digests.index(item) for item in digests]
    if not c:
        require(not ids and a.get("VERIFIED", 0) == 0, "unobserved completion")
    sends = w.get("transport", {}).get("invocations", 2 * w.get("tools", 0))
    pending = d.get("failure", {}).get("observation", {}).get("observedPrefix", {}).get("pending", 0)
    return (claims(c) if c else None, r.get("pending", pending), n("sessions"), w.get("sessionRows", []),
            n("sessionRows"), n("workflowAttempts"), w.get("turns", w.get("dispatches", 0)),
            n("toolCalls"), w.get("tools", 0), n("toolTransports"), sends, n("modelRequests"),
            n("modelRetries"), n("modelFailures"), [nat(k) for k in w.get("modelStatus", [])], n("handoffs"),
            w.get("calls", 0), n("pages"), a.get("RECEIVER_DELIVERED", 0), a.get("RECEIVER_COMMITTED", 0),
            a.get("VERIFIED", 0), ids, bool(c) and c["delivery"] == "VERIFIED", r.get("sameContent", False),
            r.get("distinctDeliveries", False), d.get("auditProof", {}).get("verified", False),
            r.get("previewComplete") is False)


def controls(doc):
    # Different denominator and recipient faults than the runtime decision probes.
    altered = doc["witness"]["modelStatus"].copy()
    altered[altered.index("200")] = "500"
    for path, bad in [
        ("witness.modelStatus", altered), ("result.coverage.modelFailures", "9"),
        ("witness.sessionRows", [0, sum(doc["witness"]["sessionRows"])]),
        ("result.receipts", doc["result"]["receipts"][:1] * 2),
        ("result.receipts", []), ("result.sameContent", False), ("result.distinctDeliveries", False),
        ("result.previewComplete", True), ("result.pending", 1), ("result.coverage.pages", "0"),
        ("witness.sessionRows", [1]), ("witness.tools", 1), ("witness.calls", 0),
        ("witness.modelStatus", ["200"]), ("audit.VERIFIED", 1), ("audit.RECEIVER_COMMITTED", 0),
        ("auditProof.verified", False), ("result.coverage.toolTransports", "0"),
        ("result.coverage.workflowAttempts", "0"), ("result.coverage.obligations", "UNKNOWN"),
    ]:
        copy = deepcopy(doc)
        node = copy
        *keys, field = path.split(".")
        for key in keys:
            node = node[key]
        node[field] = bad
        yield observation(copy)


def probes(doc):
    c = deepcopy(doc["result"]["coverage"])
    pages = nat(c.pop("pages"))
    del c["sourceOK"]
    c.update(viewOK=False, delivery="PENDING", complete=False, verifiedThroughCut=False)
    s = dict(actualPages=pages, boundPages=pages, verifiedBytes=nat(c["bytes"]),
             verifiedMembers=nat(c["members"]), eof=True, bound=True, spentReceipt=True,
             spentDelivery=True, authorizedBefore=True, available=True, unexpired=True, audit=True,
             authorizedAfter=True)
    yield c, s
    for k, v in dict(requestedView="CAUSAL", profile="BEST_EFFORT", finality="LIVE", denominatorKnown=False,
                     structure="UNKNOWN", attribution="VERIFIED", content="PARTIAL", disclosure="RESTRICTED",
                     obligations="UNKNOWN", gaps=["MISSING"], members="0").items():
        yield {**c, k: v}, s
    for i in range(3):
        for k, v in dict(expected="0", observed="0", missing="1", unexpected="1", conflicting="1").items():
            bad = deepcopy(c)
            bad["differences"][i][k] = v
            yield bad, s
    for k in c["accounting"]:
        yield {**c, "accounting": {**c["accounting"], k: "0"}}, s
    for k, v in s.items():
        if k != "bound":
            yield c, {**s, k: False if type(v) is bool else v - 1}
    for key in ("manifestDigest", "snapshotId", "deliveryId", "authEpoch", "subject", "receiver", "view"):
        yield c, {**s, "bound": False, "mismatch": key}


def encode(x):
    # Only numbers, booleans, products, lists and an optional product.
    if isinstance(x, tuple):
        return "⟨" + ",".join(encode(n) for n in x) + "⟩"
    if isinstance(x, list):
        return "[" + ",".join(encode(n) for n in x) + "]"
    if type(x) is bool:
        return "true" if x else "false"
    return str(nat(x))


def trial(row):
    opt = "none" if row[0] is None else "some " + encode(row[0])
    return "⟨" + opt + "," + ",".join(encode(x) for x in row[1:]) + "⟩"
