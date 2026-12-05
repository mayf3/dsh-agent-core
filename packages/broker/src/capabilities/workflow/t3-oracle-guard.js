/**
 * @agent-core/broker/src/capabilities/workflow/t3-oracle-guard.js —
 * WPBC-T7 double-enforcement client-side guard (Lean 4 T7 oracle).
 *
 * Intercepts `Workflow Assistance Action.escalate_to_human` BEFORE any HTTP
 * is sent to svc-workflow. The single source of truth is the proven native
 * binary `certified_preflight check-escalate` (path injected via
 * `T7_ORACLE_BIN`; never a drifted hardcoded temp path):
 *
 *   exit 0   -> allowed (rounds exhausted or irreversible-external node)
 *   exit 2   -> { allowed:false, code:'t3_escalation_locked' } -> HARD BLOCK,
 *               zero HTTP reaches svc-workflow; the caller receives a
 *               structured refusal with an advance-or-internal-review hint.
 *
 * Context resolution is best-effort and fail-safe for external gates:
 *   - nodeKey is read from args.escalation.supportingPayload.nodeKey;
 *   - rounds  from args.escalation.attemptCount (else 0);
 *   - if nodeKey cannot be resolved client-side, or the oracle subprocess
 *     fails/times out, the call PASSES THROUGH (never swallowing a genuine
 *     external escalation) and the AUTHORITATIVE server-side guard in
 *     svc-workflow re-checks with the real node key and rounds.
 *
 * Zero module state: every call spawns the oracle fresh (cold start
 * p50=17.6ms / p95=19.2ms measured on 20 real runs, V3 evidence).
 */

import { spawn } from 'node:child_process'

const DEFAULT_K_MAX = 5

function runOracle(oracleBin, nodeKey, rounds, kMax, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = ''
    let settled = false
    const child = spawn(oracleBin, [
      'check-escalate',
      '--node-key', String(nodeKey),
      '--rounds', String(rounds),
      '--kmax', String(kMax),
    ], { timeout: timeoutMs })
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    child.on('error', (error) => finish({ kind: 'unavailable', detail: `spawn failed: ${error?.message ?? error}` }))
    child.on('timeout', () => finish({ kind: 'unavailable', detail: `oracle timed out after ${timeoutMs}ms` }))
    child.on('close', (code) => {
      let parsed = null
      try { parsed = JSON.parse(stdout) } catch { /* non-JSON stdout -> treat as unavailable */ }
      if (code === 0 && parsed?.allowed === true) {
        finish({ kind: 'allow', effect: parsed.effect, rounds: Number(parsed.rounds), kMax: Number(parsed.kMax) })
      } else if (code === 2 && parsed?.allowed === false && parsed?.code === 't3_escalation_locked') {
        finish({ kind: 'lock', effect: parsed.effect, rounds: Number(parsed.rounds), kMax: Number(parsed.kMax) })
      } else {
        finish({ kind: 'unavailable', detail: `oracle exit ${code} with unexpected output` })
      }
    })
  })
}

/**
 * @param {object} p
 * @param {string} p.oracleBin - absolute path to certified_preflight (T7_ORACLE_BIN).
 * @param {number} [p.kMax] - internal correction rounds budget (default 5).
 * @param {number} [p.timeoutMs] - oracle subprocess timeout (default 5000ms;
 *   measured p95 = 19.2ms).
 * @param {(msg: string) => void} [p.log]
 * @returns {{ escalateToHuman: (args: object) => Promise<object> }}
 *   verdict: { decision: 'blocked', refusal } | { decision: 'passthrough', reason }
 *   | { decision: 'passthrough_degraded', reason }
 */
export function createT3OracleGuard({ oracleBin, kMax = DEFAULT_K_MAX, timeoutMs = 5000, log = () => {} } = {}) {
  return {
    async escalateToHuman(args) {
      const supporting = args?.escalation?.supportingPayload ?? null
      const nodeKey = typeof supporting?.nodeKey === 'string' && supporting.nodeKey !== ''
        ? supporting.nodeKey
        : null
      const rawRounds = args?.escalation?.attemptCount ?? supporting?.attemptCount
      const rounds = Number.isSafeInteger(rawRounds) && rawRounds >= 0 ? rawRounds : 0
      if (nodeKey === null) {
        // 无法确认节点 → 绝不吞掉真实外发安全门：放行到服务端权威裁判。
        log(`[t3-guard] escalate_to_human passed through: nodeKey unresolvable client-side (server-side T7 guard is authoritative)`)
        return { decision: 'passthrough', reason: 'node_key_unresolvable_client_side' }
      }
      const oracle = await runOracle(oracleBin, nodeKey, rounds, kMax, timeoutMs)
      if (oracle.kind === 'lock') {
        log(`[t3-guard] escalate_to_human BLOCKED by Lean T7 oracle (nodeKey=${nodeKey} effect=${oracle.effect} rounds=${oracle.rounds}/${oracle.kMax})`)
        return {
          decision: 'blocked',
          refusal: {
            code: 't3_escalation_locked',
            effect: oracle.effect,
            rounds: oracle.rounds,
            kMax: oracle.kMax,
            hint: '纯内部节点且未达内部纠错上限，禁止升级人类；请写明合理假设继续推进或提交内部审稿',
          },
        }
      }
      if (oracle.kind === 'allow') {
        return { decision: 'passthrough', reason: 'oracle_allow', effect: oracle.effect }
      }
      // oracle 异常/超时：确定性降级 —— 放行到服务端权威裁判并留结构化告警。
      log(`[t3-guard] oracle unavailable (${oracle.detail}); passing through to server-side T7 guard`)
      return { decision: 'passthrough_degraded', reason: oracle.detail }
    },
  }
}
