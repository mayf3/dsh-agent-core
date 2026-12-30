// Installation choice is fixed before any route or per-agent environment is read.
const selected = process.env.AGENT_CORE_SESSION_HARNESS_SHA
const paired = '69f2b1903418ddd4466b076a28d3f70a1070bd7e'
const base = '514ab7b0029141b88c807704764d0d3e1eea1da4'
const version = '0.1.0-rc.8'

function mismatch(code) {
  throw Object.assign(new Error('Incompatible session Harness binding'), { code })
}

export function subscriptionHarnessCommit(tuple) {
  if (selected === undefined) return tuple.dshCommit
  if (tuple.dshVersion !== version) mismatch('dsh_version_mismatch')
  if (selected !== paired || tuple.dshCommit !== base) mismatch('dsh_commit_mismatch')
  return paired
}

export function verifySessionHarness(identity) {
  if (selected === undefined) return identity
  if (selected !== paired || identity?.commit !== paired) mismatch('dsh_commit_mismatch')
  if (identity.version !== version) mismatch('dsh_version_mismatch')
  return identity
}
