import { check, hash, ordinal } from '../../../../broker/src/capabilities/workflow/trace-wire/wire.js'

/** The grant to start protected work and custody of work already in flight
 * are different lifetimes. Never revive a stale deployment within an epoch. */
export function executionAuthority(clock = Date.now) {
  let grant
  let isolated = false
  let last = clock()

  function requireStart() {
    const now = clock()
    try {
      check(grant && !isolated && now >= last && now < grant.until &&
        hash(grant.record) === grant.commitment && grant.current() === true && grant.inference() === true &&
        (!grant.worker || grant.worker() === true),'UNFENCED_ROUTE')
      last = clock()
      check(last >= now && last < grant.until,'UNFENCED_ROUTE')
      return grant.until
    } catch (error) {
      isolated = true
      throw error
    }
  }
  function bind({record,current,commitment},inference) {
    check(!grant && !isolated && hash(record) === commitment && ordinal(record.createdAt) <= BigInt(clock()))
    grant = {record,current,commitment,until:Number(ordinal(record.expiresAt,1)),inference}
    requireStart()
  }
  function attach({available,buildDigest}) {
    requireStart()
    check(!grant.worker && grant.record.harness.build === buildDigest,'UNPAIRED_BUILD')
    grant.worker = available
    requireStart()
  }
  function build(measured) {
    requireStart()
    check(grant.record.harness.build === measured,'UNPAIRED_BUILD')
  }
  return Object.freeze({bind,attach,build,requireStart,stop:() => {isolated = true}})
}
