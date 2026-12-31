#!/usr/bin/env node
/**
 * production-runtime — thin launcher for the Agent Core Production Runtime
 * (PRODUCTION_RUNTIME_V1). All behavior lives in
 * packages/production-runtime/src/entry.js; this file only boots it. This is
 * the ProgramArguments[0] target of the launchd supervision unit
 * (scripts/production-runtime-launchd.mjs).
 */

import { assertProductionArchitecture } from '../packages/production-runtime/src/native-arm64/admission.js'
import { assertNativeBroker } from '../packages/production-runtime/src/native-arm64/broker-admission.js'

async function main() {
  assertProductionArchitecture()
  if (process.argv.includes('--owner-inquiry-harness') ||
      process.env.WORKFLOW_OWNER_FOLLOWUP_ENABLED?.trim().toLowerCase() === 'true') {
    await assertNativeBroker()
  }
  const { takeOwnerFollowupInstallation } = await import(
    '../packages/production-runtime/src/workflow/owner-round/launch.js'
  )
  const ownerFollowupInstallation = takeOwnerFollowupInstallation()
  if (process.env.WORKFLOW_OWNER_FOLLOWUP_ENABLED?.trim().toLowerCase() === 'true' && !ownerFollowupInstallation) {
    process.stderr.write('[production-runtime] WARN owner_followup_unavailable: trusted registration absent or invalid\n')
  }
  const { runProductionRuntime } = await import('../packages/production-runtime/src/entry.js')
  return runProductionRuntime(undefined, undefined, { ownerFollowupInstallation })
}

main().catch((error) => {
  process.stderr.write(`[production-runtime] FATAL ${error?.stack ?? error}\n`)
  process.exit(2)
})
