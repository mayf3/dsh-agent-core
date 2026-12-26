import { check } from '../../packages/execution-history/src/workflow-trace-source/wire.js'
import { setTimeout as delay } from 'node:timers/promises'

/** Stop new disclosures first. All outstanding release records must settle.
 * A failed drain does not permit an Auth commitment. */
export async function revoke({ identity,service,run,reader,config }) {
  const { access,receiver,corePort,record } = config
  return identity.revoke(async () => {
    reader.stop()
    const deadline = Date.now() + 20_000
    while (reader.busy() || receiver.inFlight()) {
      check(Date.now() < deadline,'REVOCATION_UNPROVEN')
      await delay(10)
    }
    check(access.blocked() && access.inFlight() === 0)
    corePort.stop()
    const svc = await service.control('revoke')
    check(svc.isolated === true && svc.inFlight === 0,'REVOCATION_UNPROVEN')
    await run.harness.close()
    await receiver.close()
    check(!corePort.active() && !receiver.alive() && !run.harness.alive() && !reader.busy() && receiver.inFlight() === 0)
    return { closedEpoch:record.reader.authEpoch,
      processes:[['Core',process.pid],['Harness',run.harness.pid],['Svc',service.pid],['Receiver',receiver.pid]]
        .map(([role,pid]) => ({role,pid,isolated:true,inFlight:0})) }
  })
}
