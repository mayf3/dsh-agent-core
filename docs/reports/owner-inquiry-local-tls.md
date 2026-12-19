# Local inquiry HTTPS client

## Implementation brief and controlled rehearsal

The owner requested local service placement. The delegated Core work covers
only the private HTTPS trust anchor used by the existing inquiry client. The
implementer may edit and test this isolated branch and prepare a local commit.
There is no production, issuance, deployment, remote write or merge authority
in this brief.

```text
SPEC_GOVERNANCE_MODE = PREFLIGHT
TARGET_REPOSITORY = mayf3/dsh-agent-core
BASE_HEAD = 76d413df61515bf1280a4e9ce08237715cfee9c9
REVIEW_TARGET_HEAD = 2be20f4193ced93ddef8687020e55ee22b4cea53
CURRENT_BASE_HEAD = 76d413df61515bf1280a4e9ce08237715cfee9c9 (github/main)
ROUTE_STAGE = IMPLEMENTATION
AUTHORITY_ACCEPTED_IN_BASE = YES
AUTHORITY_ACTION = REUSE
PRIMARY_AUTHORITY = AGENT_CORE_OWNER_INQUIRY_V1 CTR-OI-001/003/006 @ c8d97e0a04de53bdb8104ad9975cef05b5506798
RELATED_AUTHORITIES = AUTH_SERVICE_OWNER_INQUIRY_V1 CTR-OI-002/003 @ a6c3a0cd6e0c3f364c2556fc81dfa57a04af94fd
IMPLEMENTATION_AUTHORITY = contracts
ATOMIC_SPEC_IMPLEMENTATION_PERMITTED = NO
PLAN_LEVEL = BRIEF
ASSURANCE_LEVEL = CONTROLLED
EXECUTION_MANDATE = VALID
MUTATION_AUTHORIZATION = VALID
ISOLATED_WRITE_SURFACE = YES
CONTROLLED_RUNBOOK_REQUIRED = YES
SPEC_GAP_DEPENDENCY = NONE
EVIDENCE_REVIEWABILITY = PASS
LIVE_AUTHORITY_GAP = NONE
OWNER_DECISION_REQUIRED = NO
EMERGENCY_STATE = NONE
EMERGENCY_ACTION = NONE
INCIDENT_REFERENCE = NOT_APPLICABLE
BASE_IMPACT = BOUNDED
IMPLEMENTATION_ALLOWED = YES
MERGE_READY = NO
OPERATION_ALLOWED = NO
NEXT_ACTION = CONTINUE
```

The first preflight used #739 at its reviewed head. The merged parent has
the identical Git tree, verified by comparing both commits before continuing.
At this base the direct HTTPS client uses default trust only
(`packages/product-api/src/owner-inquiry/auth.js`). The accepted contracts
already select a trusted HTTPS origin for direct OAuth and JWKS. An origin-local
CA implements this selection within the same issuer, SERVICE, grants, wire
schema and one-use protocol. Retain ordinary HTTPS behavior on other origins.
No new endpoint on the Auth side is authorized by this change. No assumptions
about installed listeners or private files were used.

For this implementation the exact origin `https://127.0.0.1:14431` requires
one deployment CA in `issuer-ca.pem` beside the private authorization, under
the same owner, regular-file, single-link and permission checks. The CA DER
digest participates in the existing one-use pin. The service certificate is
issued directly by that CA for server authentication, with only the loopback
IP SAN and at most 24 hours of validity. Keep system, Broker and other clients'
trust unchanged. No private key or new credential belongs in Core.

1. Use only the isolated branch and a disposable local TLS fixture. Generate
   temporary PKI and synthetic identities, bind only an ephemeral IPv4 loopback
   port, and substitute only that port in the test process. Never send to the
   deployment port or copy production data. Remove all fixture files on exit.
2. Exercise fresh OAuth and JWKS over TLS 1.3, authorization and reply readback,
   changed trust before disclosure and before admission, invalid peers, absent
   or ambiguous CA material, and no fallback. Check the existing suite and
   structure limits. Record the results, not credentials or raw exchanges.
3. Stop on authority drift, different issuer, extra permissions, shared trust,
   real network dependency or uncertain results. Discard only isolated fixtures
   on failure. Review must independently verify the final commit and any changed
   base before merge. End when the focused evidence and clean local candidate
   are available. Live verification remains out of scope.

## Isolated receipt

On the merged #739 tree `e5dfb27d23d98f5e4b294fc014aa66546caa5858`
with this change, Node v26.7.0 passed all 20 tests in
`node --test packages/product-api/test/conversation/owner-inquiry-*.test.js`.
The test process had no local `node_modules`. Four TLS cases exercised a real
HTTPS handshake against ephemeral synthetic keys and the direct client. One
synthetic submission had exactly one execution and its receipt survived fresh
readback. No HTTP request reached an invalid peer. A different CA, origin or
unissued approval caused zero authentication attempts. Governance integrity
passed with `python3 -B .agents/tools/verify_governance.py --target . --require-accepted`.
This receipt makes no claim about the actual deployment, its Node version,
an installed issuer, an Agent response or business progress.
