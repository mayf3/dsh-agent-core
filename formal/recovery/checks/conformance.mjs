import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { equal } from './support.mjs'
import { guardMatrix, operatorCases } from './guards.mjs'
import { lifecycleCases } from './lifecycle.mjs'

const [runtimeRoot, oraclePath, outputPath] = process.argv.slice(2)
if (!runtimeRoot || !oraclePath || !outputPath) throw new Error('runtime root, Lean oracle and output required')
const load = relative => import(pathToFileURL(resolve(runtimeRoot, relative)).href)
const state = await load('packages/agent-router/src/reconciliation/state-machine.js')
const event = await load('packages/agent-router/src/process/event-correlation.js')
const spawn = await load('packages/agent-router/src/process/spawn.js')
const { TurnReconciliationStore: Store } = await load('packages/agent-router/src/reconciliation/store.js')
const { AgentProcess: Process } = await load('packages/agent-router/src/process/agent-process.js')
const { operatorExactGenerationRecovery: recover } = await load('packages/agent-router/src/operator-exact-generation-recovery.js')
for (const name of ['markFenceCleared', 'settleLate', 'commitRecoveryShutdown']) {
  equal(Store.prototype[name], state.settlementMethods[name], 'store-production-composition')
}
for (const name of ['trySettleExecution', 'releaseFence', 'performUnknownRecovery']) {
  equal(Process.prototype[name], event.eventCorrelationMethods[name], 'process-event-composition')
}
for (const name of ['attachChild', 'onChildExit']) {
  equal(Process.prototype[name], spawn.spawnMethods[name], 'process-exit-composition')
}
const modules = { Store, Process, recover, proof: state.hasSettledTerminationProof }
const oracle = JSON.parse(await readFile(oraclePath, 'utf8'))
const result = {
  guard: guardMatrix(modules, oracle),
  operator: await operatorCases(modules),
  lifecycle: await lifecycleCases(modules, oracle),
  limits: ['synthetic transaction/query adapter', 'fake child only', 'no application refinement',
    'no OS/tool termination or crash durability proof'],
}
await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify({ status: 'PASS', ...result }))
