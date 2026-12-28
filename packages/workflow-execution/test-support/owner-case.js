// A test Svc response and an admitted Router request are distinct cuts.
// Change the version in the test's detail source when the case is opened.
// The production caller supplies authorize and makes every decision.
export function ownerCase(version, assistanceCaseId = '6d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e77') {
  return {
    version,
    async open(authorize) {
      const receipt = {
        assistanceCaseId, ownerPrincipalId: '7d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e88',
        workflowStateVersion: ++this.version, eventSequence: this.version + 1, escalated: true,
      }
      if (!await authorize(receipt)) return { ok: false, code: 'unconfirmed' }
      return { ok: true, ...receipt, ownerAgentId: 'agt_domain-owner',
        requestId: 'wfassist-' + assistanceCaseId.toLowerCase() }
    },
  }
}
