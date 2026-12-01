"""Whole public-service / HTTP adapter blocks; no HTTP-auth formal theorem."""
import hashlib
from binding import extract, extract_service, lex, matching, position, require_order

def check_http(root, extracted, file_hashes):
    api_path = "packages/product-api/src/index.js"
    source = (root / api_path).read_text()
    file_hashes[api_path] = hashlib.sha256(source.encode()).hexdigest()
    for name in ["authenticateManagement", "exactGenerationRecovery"]:
        block = extract(source, name)
        extracted["http." + name] = {"file": api_path, "line": block["line"],
            "source": block["source"], "sha256": hashlib.sha256(block["source"].encode()).hexdigest()}
    body = lex(extracted["http.exactGenerationRecovery"]["source"])
    require_order(body, "const principal = authenticateManagement(req)",
        "const keys = Object.keys(body)", "keys.length !== 2",
        "const result = await router.operatorExactGenerationRecovery({ agentId, generation },",
        "if (result?.result !== 'recovered') throw",
        "return { agentId, generation, cleared: true, audit:")
    position(body, "audit: event => log.log('exact-generation-recovery', JSON.stringify({ ...event, principal }))")
    position(body, "case 'TERMINATION_PROOF_UNAVAILABLE':")
    position(body, "case 'AGENT_DISABLED': code = 'EXACT_GENERATION_FENCE_MISMATCH'; break")
    position(body, "case 'INVALID_RECOVERY_REQUEST': code = 'VALIDATION_ERROR'; break")
    position(body, "case 'FENCE_CAS_FAILED': code = 'EXACT_GENERATION_CAS_CONFLICT'; break")
    position(body, "case 'AGENT_PROCESS_RECOVERY_STARTUP_BLOCKED': code = 'MANAGEMENT_UNAVAILABLE'; break")
    tokens = lex(source)
    callback = position(tokens, "createServer(async (req, res) => {")
    start = next(i for i in range(callback, len(tokens)) if tokens[i].text == "{")
    end = matching(tokens, start, "{", "}")
    require_order(tokens[start:end + 1],
        "req.method === 'POST' && url.pathname === '/agent-process/exact-generation-recovery'",
        "const result = await exactGenerationRecovery(req, await readBody(req))",
        "json(res, 200, result)")
    callback_source = source[tokens[start].start:tokens[end].end]
    extracted["http.serverCallback"] = {"file": api_path, "source": callback_source,
        "sha256": hashlib.sha256(callback_source.encode()).hexdigest()}
    service = extract_service((root / "packages/agent-router/src/index.js").read_text())
    position(lex(service),
        "operatorExactGenerationRecovery: (request, options = {}) => operatorExactGenerationRecovery(request,")
    position(lex(service), "audit: options.audit")

def reintroduce_shadow(root):
    path = root / "packages/agent-router/src/index.js"
    source = path.read_text()
    service = extract_service(source)
    start = source.index(service)
    end = start + len(service) - 1
    path.write_text(source[:end] +
        "\n    operatorExactGenerationRecovery: registry.operatorExactGenerationRecovery,\n" + source[end:])

def public_shadow_evidence(exit_code, text):
    """Accept only the intended live-REAP assertion and its exact runtime facts."""
    import json
    import re
    title = "published recovery service cannot clear a live REAP slot"
    match = re.search(r"^# Subtest: " + re.escape(title) +
        r"\n(.*?)(?=^# Subtest:|\Z)", text, re.M | re.S)
    if exit_code == 0 or match is None:
        return None
    body = match.group(1)
    if not re.search(r"^not ok \d+ - " + re.escape(title) + r"$", body, re.M):
        return None
    if not re.search(r"code: ['\"]?ERR_ASSERTION['\"]?", body):
        return None
    if not re.search(r"expected: ['\"]?LIVE_GENERATION_OWNERSHIP['\"]?", body):
        return None
    expected = {"rawCleared": True, "slotBefore": "REAP", "slotAfter": "EMPTY", "fence": "active"}
    for line in body.splitlines():
        if not line.startswith("# {"):
            continue
        try:
            facts = json.loads(line[2:])
        except json.JSONDecodeError:
            continue
        if all(type(facts.get(key)) is type(value) and facts[key] == value for key, value in expected.items()):
            return expected
    return None
