"""Bounded lexical whole-function checks; executable semantics are checked separately."""
from dataclasses import dataclass
import hashlib
import json

ROUTER = "packages/agent-router/src/"
TARGETS = {
    "operator": (ROUTER + "operator-exact-generation-recovery.js", ["validateRequest", "operatorExactGenerationRecovery"]),
    "store": (ROUTER + "reconciliation/state-machine.js", ["requiresRealExit",
        "hasSettledTerminationProof", "hasRegistryCleanupProof", "markFenceCleared", "settleLate", "commitRecoveryShutdown"]),
    "event": (ROUTER + "process/event-correlation.js", ["feedExecution",
        "trySettleExecution", "finishExecution", "releaseFence", "performUnknownRecovery"]),
    "exit": (ROUTER + "process/spawn.js", ["attachChild", "onChildExit"]),
    "admission": (ROUTER + "process-registry.js", ["assertRecoveryAdmission", "ensureRunning", "casEmptySlot", "startProcessForSlot"]),
}

@dataclass
class Token:
    text: str
    start: int
    end: int

def lex(source):
    result, pos = [], 0
    while pos < len(source):
        char = source[pos]
        if char.isspace():
            pos += 1
            continue
        if source.startswith("//", pos):
            end = source.find("\n", pos)
            pos = len(source) if end < 0 else end
            continue
        if source.startswith("/*", pos):
            end = source.find("*/", pos + 2)
            if end < 0:
                raise ValueError("unterminated comment")
            pos = end + 2
            continue
        start = pos
        if char in "'\"`":
            quote = char
            pos += 1
            while pos < len(source):
                if source[pos] == "\\":
                    pos += 2
                elif source[pos] == quote:
                    pos += 1
                    break
                else:
                    pos += 1
            else:
                raise ValueError("unterminated string")
        elif char.isalnum() or char in "_$":
            pos += 1
            while pos < len(source) and (source[pos].isalnum() or source[pos] in "_$"):
                pos += 1
        else:
            operator = next((op for op in ["===", "!==", "=>", "?.", "??", "&&", "||",
                "==", "!=", ">=", "<=", "++", "+=", "..."] if source.startswith(op, pos)), char)
            pos += len(operator)
        result.append(Token(source[start:pos], start, pos))
    return result

def matching(tokens, start, opening, closing):
    depth = 0
    for index in range(start, len(tokens)):
        if tokens[index].text == opening:
            depth += 1
        elif tokens[index].text == closing:
            depth -= 1
            if depth == 0:
                return index
    raise ValueError("unbalanced selected source")

def extract(source, name):
    tokens, found = lex(source), []
    for i, token in enumerate(tokens[:-1]):
        if token.text != name or tokens[i + 1].text != "(":
            continue
        end_params = matching(tokens, i + 1, "(", ")")
        if end_params + 1 < len(tokens) and tokens[end_params + 1].text == "{":
            end = matching(tokens, end_params + 1, "{", "}")
            found.append((token.start, tokens[end].end, tokens[end_params + 1:end + 1]))
    if len(found) != 1:
        raise ValueError(f"expected one complete {name}, saw {len(found)}")
    start, end, body = found[0]
    return {"start": start, "end": end, "line": source.count("\n", 0, start) + 1,
            "source": source[start:end], "tokens": body}

def values(tokens):
    return [token.text for token in tokens]

def position(body, pattern, after=0):
    haystack = values(body) if body and isinstance(body[0], Token) else body
    needle = values(lex(pattern))
    for i in range(after, len(haystack) - len(needle) + 1):
        if haystack[i:i + len(needle)] == needle:
            return i
    raise ValueError("missing control-flow structure: " + pattern)

def require_order(body, *patterns):
    offset = 0
    for pattern in patterns:
        offset = position(body, pattern, offset) + 1

def top_level(body):
    output, depth = [], 0
    for token in body[1:-1]:
        if token.text == "{":
            depth += 1
        elif token.text == "}":
            depth -= 1
        elif depth == 0:
            output.append(token.text)
    return output

def extract_service(source):
    tokens = lex(source)
    start = position(tokens, "const service = {") + 3
    end = matching(tokens, start, "{", "}")
    body = tokens[start:end + 1]
    top = top_level(body)
    count = sum(top[i:i + 2] == ["operatorExactGenerationRecovery", ":"] for i in range(len(top) - 1))
    if count != 1:
        raise ValueError(f"public service guarded operator shadow: {count} properties")
    position(body, "operatorExactGenerationRecovery:")
    position(body, "ensureRunning: registry.ensureRunning")
    return source[tokens[start].start:tokens[end].end]

def check_binding(root, out, require_public=True):
    extracted, file_hashes = {}, {}
    for group, (relative, names) in TARGETS.items():
        source = (root / relative).read_text()
        file_hashes[relative] = hashlib.sha256(source.encode()).hexdigest()
        for name in names:
            f = extract(source, name)
            extracted[group + "." + name] = {"file": relative, "line": f["line"],
                "sha256": hashlib.sha256(f["source"].encode()).hexdigest(), "source": f["source"]}
    def body(key):
        return lex(extracted[key]["source"])
    op = body("operator.operatorExactGenerationRecovery")
    position(op, "record?.agentId === agentId && record.processGeneration === generation")
    position(op, "records.length !== 1")
    position(op, "snapshot?.handle !== record.handle || !matches(snapshot) || !hasSettledTerminationProof(snapshot)")
    require_order(op, "validateRequest(request)", "const records", "const hasLiveOwnership",
        "const snapshot", "recordRecoveryAction(record.handle", "markFenceCleared(record.handle", "await ensureRunning(agentId)")
    flat = top_level(extract((root / TARGETS["operator"][0]).read_text(), "operatorExactGenerationRecovery")["tokens"])
    if "await" in flat[:position(flat, "markFenceCleared(record.handle")]:
        raise ValueError("async gap on successful operator proof-to-cleanup path")
    guard = body("store.markFenceCleared")
    require_order(guard, "if (record.fenceState === 'cleared') return false",
        "if (!hasSettledTerminationProof(record)) return false",
        "if ((requiresRealExit(record) || record.recoveryState === 'blocked')",
        "this.mutateRecord", "candidate.fenceState = 'cleared'")
    position(guard, "&& !hasRegistryCleanupProof(record)) return false")
    proof = body("store.hasSettledTerminationProof")
    position(proof, "record?.state !== 'settled' || !TERMINATION_EVIDENCE_TYPES.includes(record.terminationEvidence)")
    position(proof, "!requiresRealExit(record) || (Number.isSafeInteger(record.exitObservedAt) && record.exitObservedAt >= 0)")
    position(body("store.hasRegistryCleanupProof"),
        "(record.attemptedActions ?? []).filter(action => action.action === 'registry_cleanup').at(-1)")
    require_order(body("store.settleLate"), "if (record.state === 'settled')", "return { won: false",
        "this.mutateRecord", "if (exitObserved)", "candidate.state = 'settled'",
        "candidate.lateOutcome = lateOutcome", "if (finalAssistantOutput !== undefined)")
    require_order(body("event.trySettleExecution"), "if (execution.settled) return",
        "if (this.recoveryReapCommittedHandle === execution.handle) return", "this.store.settleLate", "this.finishExecution")
    require_order(body("event.releaseFence"), "this.store.markFenceCleared?.(handle)",
        "if (cleared === false && this.store.getTurnReconciliation?.(handle)?.snapshot?.fenceState !== 'cleared') return false",
        "this.activeUnknownFences.delete(handle)")
    recovery = body("event.performUnknownRecovery")
    require_order(recovery, "this.store.claimRecovery", "if (execution.settled",
        "this.store.commitRecoveryShutdown", "this.registryIntegration?.casReap",
        "this.recoveryReapCommittedHandle = handle", "await this.shutdown")
    span = values(recovery)[position(recovery, "this.store.commitRecoveryShutdown"):
        position(recovery, "this.recoveryReapCommittedHandle = handle")]
    if "await" in span:
        raise ValueError("async gap before committed-handle retention")
    position(body("exit.attachChild"), "child.once('exit', (code, signal) => this.onChildExit(code, signal))")
    exited = body("exit.onChildExit")
    require_order(exited, "this.exit = { code, signal }", "this.inputFrozen = true",
        "const exitExecutions = [...this.executions.values()]", "this.replayExecutionFromWatermark(execution)",
        "if (execution.terminalEvent !== null)", "lateOutcome: failed ? 'late_failed' : 'late_completed'",
        "lateOutcome: 'terminated_without_outcome'", "this.finishExecution", "const registryCleaned",
        "this.store.markRegistryCleanupBlocked", "return", "action: 'registry_cleanup', result: 'succeeded'",
        "this.releaseFence", "this.transition('EXITED')", "this.exitResolve")
    if values(exited).count("exitObserved") != 2:
        raise ValueError("exit proof missing from one settlement branch")
    position(body("admission.assertRecoveryAdmission"),
        "typeof store.admissionBlockerForAgent === 'function' ? store.admissionBlockerForAgent(agentId) : store.activeFenceForAgent?.(agentId)")
    require_order(body("admission.ensureRunning"), "assertRecoveryAdmission(reconciliationStore, agentId)",
        "const initial = lifecycleSlots.get(agentId)", "installStartup(agentId)")
    require_order(body("admission.casEmptySlot"), "slot.processRef !== proc",
        "slot.generation !== proc.processGeneration", "slot.ownershipToken !== (proc.ownershipToken ?? null)",
        "return false", "lifecycleSlots.delete(agentId)")
    position(body("admission.startProcessForSlot"), "casEmpty: (proc) => casEmptySlot(agentId, proc)")
    position(body("admission.startProcessForSlot"), "processGeneration: entry.generation")
    position(body("admission.startProcessForSlot"), "reconciliationStore, registryIntegration,")
    index_path = ROUTER + "index.js"
    index_source = (root / index_path).read_text()
    if require_public:
        service = extract_service(index_source)
        extracted["wiring.publicService"] = {"file": index_path, "source": service,
            "sha256": hashlib.sha256(service.encode()).hexdigest()}
    file_hashes[index_path] = hashlib.sha256(index_source.encode()).hexdigest()
    for relative in [ROUTER + "process/agent-process.js", ROUTER + "reconciliation/store.js"]:
        file_hashes[relative] = hashlib.sha256((root / relative).read_bytes()).hexdigest()
    if require_public:
        from http_binding import check_http
        check_http(root, extracted, file_hashes)
    out.mkdir(parents=True, exist_ok=True)
    (out / "extracted-functions.json").write_text(json.dumps(extracted, indent=2) + "\n")
    return {"functions": len(extracted), "sources": file_hashes,
        "publicServiceBinding": "PASS" if require_public else "PENDING",
        "methodComposition": "checked on actual production prototypes"}
