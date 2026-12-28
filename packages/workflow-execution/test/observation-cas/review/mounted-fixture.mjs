import { createHash } from 'node:crypto'
import { INSTANCE, INTENT, VISIT } from '../fixture.js'

const poller = 'agt_test-poller'
const ownerAgent = 'agt_domain-owner'
const receipt = {
  escalated: true, workflowStateVersion: 8, eventSequence: 8,
  assistanceCaseId: '6d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e77',
  ownerPrincipalId: '7d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e88',
}
const command = createHash('sha256').update(JSON.stringify([
  'workflow.execution.exhausted.v1', 'synthetic', INSTANCE, VISIT, INTENT, 3,
])).digest('hex')

export { poller, ownerAgent, receipt, command }
