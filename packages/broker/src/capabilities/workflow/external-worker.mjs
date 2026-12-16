/**
 * @agent-core/broker — External Worker & Workflow Intake capability manifests.
 *
 * Pure-data HTTP binding to the local `personal-agent` loopback service
 * (SPEC-EXT-WORKER-BROKER-V1 / SPEC-WORKFLOW-INTAKE-V1). Mirrors the
 * `life-workbench.mjs` pattern: no credentials, transport or runtime logic
 * lives here.
 *
 * Security boundaries preserved by manifest shape:
 * - No `approve` operation is exposed: owner handoff confirmation stays
 *   exclusively in the logged-in personal workbench UI.
 * - No `explicit_owner_grant` argument is exposed: resuming a live interactive
 *   session cannot be self-authorized by a model.
 * - No `idempotency_key` argument is exposed: `start` and `instantiate_intake`
 *   set `http.idempotencyKey: true` so the trusted transport generates and
 *   forwards `Idempotency-Key` (and reuses it only on 401 retry).
 */
import { withTransportErrors } from '../../transport.js'

const target = {
  targetId: 'personal-agent',
  allowedOrigin: 'http://127.0.0.1:18765',
  audience: 'personal-agent',
}

export function manifests(wrapTransportErrors) {
  const make = (id, description, scope, operations) =>
    wrapTransportErrors({
      id,
      toolName: id,
      name: id,
      description,
      requiredScopes: [scope],
      errors: [
        { code: 'invalid_arguments', description: 'Invalid business parameters' },
        { code: 'unsupported_operation', description: 'Operation is not available' },
      ],
      operations,
    })

  const op = (name, description, method, path, properties = {}, required = [], extra = {}) => ({
    name,
    description,
    arguments: { properties, required, additionalProperties: false },
    result: { type: 'json' },
    errors: ['invalid_arguments'],
    http: { target: target.targetId, method, path, ...extra },
  })

  const str = (description, nonBlank = false) =>
    nonBlank ? { type: 'string', description, nonBlank: true } : { type: 'string', description }
  const bool = (description) => ({ type: 'boolean', description })
  const int = (description, minimum, maximum) => ({ type: 'integer', description, minimum, maximum })
  const obj = (description) => ({ type: 'object', description })
  const arr = (description) => ({ type: 'array', description })

  const startProps = {
    visit_id: str('Workflow task visit identifier', true),
    engine: str('External worker engine (codex or zcode)', true),
    task_packet: obj('Structured task packet for the external worker'),
    workspace_mode: str('isolated_worktree (default) or resume_session'),
    idle_verified: bool('Whether the target interactive session was verified idle'),
    workspace_path: str('Target worktree or workspace path'),
    session_ref: str('Opaque native session reference when applicable'),
    max_runs: int('Hard per-visit run budget cap', 1, 5),
    persist_wake: bool('Must remain true to persist a wake cursor before launch'),
  }

  const reconcileProps = {
    visit_id: str('Workflow task visit identifier', true),
    run_id: str('External worker run identifier', true),
    new_status: str('Observed run status (running, unknown, completed, failed)', true),
    native_turn_id: str('Observed native engine turn identifier'),
    output_summary: str('Bounded summary of observed run output'),
  }

  const advanceProps = {
    visit_id: str('Workflow task visit identifier', true),
    deterministic_evidence_verified: bool('True only after deterministic verification passed'),
    evidence_summary: obj('Structured verification evidence summary'),
  }

  const escalateProps = {
    visit_id: str('Workflow task visit identifier', true),
    reason: str('Plain-language reason to escalate this visit to the owner', true),
  }

  const extractProps = {
    task_id: str('Personal workbench task identifier', true),
    target_template_key: str('Canonical workflow template key', true),
    entry_node_key: str('TASK node key to enter in the template', true),
    round_goal: str('Concrete goal for this short workflow instance', true),
    done_evidence: arr('Observable completion criteria'),
    locked_decisions: arr('Already settled decisions carried from prior chats'),
    open_items: arr('Remaining open questions for this round'),
    skipped_predecessors: arr('Evidenced predecessor nodes skipped on entry'),
    source_cursors: arr('Read-only native session cursor references'),
    auto: bool('True when initiated automatically without owner prompt'),
    intake_id: str('Existing draft intake_id to refresh'),
  }

  const instantiateProps = {
    intake_id: str('Approved workflow intake identifier', true),
    domain_id: str('Target svc-workflow domain UUID', true),
    current_revision: int('Expected task revision at instantiation time', 0, 1000000000),
    current_digest: str('Expected canonical SHA-256 handoff digest'),
    context_extra: obj('Optional extra workflow context payload'),
  }

  const reconcileIntakeProps = {
    intake_id: str('Workflow intake identifier', true),
    status: str('Reconciled intake status (instantiated, never_created, still_unknown)', true),
    instance_id: str('Observed svc-workflow instance UUID when instantiated'),
  }

  const receiptProps = {
    intake_id: str('Workflow intake identifier', true),
    receipt_id: str('Unique terminal receipt identifier', true),
    terminal_status: str('Terminal workflow instance status (completed, failed, cancelled, human_required, aborted)', true),
    summary: str('Concise summary of the completed or terminated instance', true),
    artifacts: arr('Output artifact paths or references'),
  }

  return [
    make(
      'external_worker_read',
      'Read-only queries for external worker runs, wake cursors, native session context, and workflow intake drafts in personal-agent.',
      'personal.worker.read',
      [
        op(
          'status',
          'Inspect visit and optional run status for an external worker visit',
          'GET',
          '/api/external-worker/status',
          { visit_id: str('Workflow task visit identifier', true), run_id: str('Optional run identifier') },
          ['visit_id'],
          { query: ['visit_id', 'run_id'] },
        ),
        op(
          'read',
          'Read bounded output summary and session page for an external worker run',
          'GET',
          '/api/external-worker/read',
          {
            visit_id: str('Workflow task visit identifier', true),
            run_id: str('External worker run identifier', true),
            cursor: str('JSON-encoded pagination cursor object'),
            limit: int('Maximum events to return', 1, 200),
          },
          ['visit_id', 'run_id'],
          { query: ['visit_id', 'run_id', 'cursor', 'limit'] },
        ),
        op(
          'due_wakes',
          'List visits with persisted active external-worker wake cursors',
          'GET',
          '/api/external-worker/due-wakes',
          { limit: int('Maximum wake entries to return', 1, 200) },
          [],
          { query: ['limit'] },
        ),
        op(
          'session_context',
          'Read bounded incremental context from a native Codex, ZCode, or DSH session',
          'GET',
          '/api/session-context/read',
          {
            ref: str('Opaque native session reference', true),
            cursor: str('JSON-encoded pagination cursor object'),
            limit: int('Maximum events to return', 1, 200),
          },
          ['ref'],
          { query: ['ref', 'cursor', 'limit'] },
        ),
        op(
          'list_intakes',
          'List workflow intake records linked to a personal workbench task',
          'GET',
          '/api/tasks/{task_id}/intakes',
          { task_id: str('Personal workbench task identifier', true) },
          ['task_id'],
          { pathParams: ['task_id'] },
        ),
        op(
          'get_intake',
          'Fetch a single workflow intake record by intake_id',
          'GET',
          '/api/intakes/{intake_id}',
          { intake_id: str('Workflow intake identifier', true) },
          ['intake_id'],
          { pathParams: ['intake_id'] },
        ),
      ],
    ),
    make(
      'external_worker_write',
      'Controlled external worker dispatch/reconciliation and workflow intake transitions in personal-agent; owner approval stays in the UI.',
      'personal.worker.write',
      [
        op(
          'start',
          'Admit an asynchronous external Codex or ZCode run with persisted wake cursor and run budget',
          'POST',
          '/api/external-worker/start',
          startProps,
          ['visit_id', 'engine', 'task_packet'],
          { body: Object.keys(startProps), idempotencyKey: true },
        ),
        op(
          'reconcile',
          'Record an observed external worker run status (running, unknown, completed, failed)',
          'POST',
          '/api/external-worker/reconcile',
          reconcileProps,
          ['visit_id', 'run_id', 'new_status'],
          { body: Object.keys(reconcileProps) },
        ),
        op(
          'advance',
          'Mark a visit ready/advanced after deterministic verification evidence is confirmed',
          'POST',
          '/api/external-worker/advance',
          advanceProps,
          ['visit_id', 'deterministic_evidence_verified'],
          { body: Object.keys(advanceProps) },
        ),
        op(
          'escalate',
          'Escalate an external worker visit to the human owner and stop automated retries',
          'POST',
          '/api/external-worker/escalate',
          escalateProps,
          ['visit_id', 'reason'],
          { body: Object.keys(escalateProps) },
        ),
        op(
          'extract_intake',
          'Create or refresh an awaiting_owner workflow handoff draft from a task card',
          'POST',
          '/api/tasks/{task_id}/intakes/extract',
          extractProps,
          ['task_id', 'target_template_key', 'entry_node_key', 'round_goal'],
          {
            pathParams: ['task_id'],
            body: Object.keys(extractProps).filter((k) => k !== 'task_id'),
          },
        ),
        op(
          'instantiate_intake',
          'Instantiate a workflow instance for an owner-approved intake record',
          'POST',
          '/api/intakes/{intake_id}/instantiate',
          instantiateProps,
          ['intake_id', 'domain_id'],
          {
            pathParams: ['intake_id'],
            body: Object.keys(instantiateProps).filter((k) => k !== 'intake_id'),
            idempotencyKey: true,
          },
        ),
        op(
          'reconcile_intake',
          'Reconcile an unknown or in-flight intake instantiation outcome',
          'POST',
          '/api/intakes/{intake_id}/reconcile',
          reconcileIntakeProps,
          ['intake_id', 'status'],
          {
            pathParams: ['intake_id'],
            body: Object.keys(reconcileIntakeProps).filter((k) => k !== 'intake_id'),
          },
        ),
        op(
          'record_receipt',
          'Record the terminal workflow instance receipt back onto the intake record',
          'POST',
          '/api/intakes/{intake_id}/receipt',
          receiptProps,
          ['intake_id', 'receipt_id', 'terminal_status', 'summary'],
          {
            pathParams: ['intake_id'],
            body: Object.keys(receiptProps).filter((k) => k !== 'intake_id'),
          },
        ),
      ],
    ),
  ]
}

const externalWorkerManifests = manifests(withTransportErrors)
export { externalWorkerManifests }
