// CTR-WEC1-006. A reserved sweep (armed) has not observed the due feed.
// A kick during a read (owed) needs one later pass, even after an error.
// Neither that obligation nor a successful kick is evidence of admission.
export function nextPollPhase(phase, event) {
  switch (event) {
    case 'start':
      return phase === 'stopped' ? 'idle' : phase
    case 'stop':
      return phase === 'idle' || phase === 'stopped' ? 'stopped' : 'draining'
    case 'tick':
      return phase === 'idle' ? 'armed' : phase
    case 'kick':
      if (phase === 'reading') return 'owed'
      return phase === 'idle' ? 'armed' : phase
    case 'begin':
      return phase === 'armed' ? 'reading' : phase
    case 'finish':
      if (phase === 'draining') return 'stopped'
      if (phase === 'owed') return 'armed'
      return phase === 'reading' ? 'idle' : phase
    default:
      throw new RangeError('workflow-execution: invalid poll event')
  }
}

export function createPollLoop({ sweep, startup, defaultIntervalMs, log, turnEnd }) {
  let phase = 'idle'
  let active, starting, timer, deadline
  let eventOnly = false, catchupOwed = false
  const closed = () => phase === 'stopped' || phase === 'draining'
  const move = event => { phase = nextPollPhase(phase, event) }
  const stopped = () => ({ ok: false, phase: 'stopped', code: 'workflow_execution_stopped' })

  function observe(pass) {
    void pass.then(result => {
      if (!result.ok && result.phase !== 'stopped') {
        log.warn?.(`workflow-execution: poll pass failed at ${result.phase} (${result.code}) — will retry next tick`)
      }
    }, error => log.error?.(`workflow-execution: poll tick failed: ${error?.message ?? error}`))
  }

  // Use the same loop's sole timer slot. In event-only mode the slot is
  // idle unless a read is owed. It never wakes discovery or execution.
  function armReadback(delay) {
    if (closed() || !eventOnly) return
    const ms = Math.min(2 ** 31 - 1, Math.max(1, delay))
    const at = Date.now() + ms
    if (deadline !== undefined && deadline <= at) return
    if (timer !== undefined) clearTimeout(timer)
    deadline = at
    timer = setTimeout(() => {
      timer = deadline = undefined
      if (eventOnly && !closed()) turnEnd.refresh(true)
    }, ms)
    timer.unref?.()
  }

  // Install the promise before any injected collaborator can call back.
  // The one finally is the only owner of release and trailing reservation.
  function launch() {
    active = Promise.resolve(starting).then(() => {
      move('begin')
      if (closed()) return stopped()
      return sweep(closed)
    }).finally(() => {
      active = undefined
      move('finish')
      if (eventOnly) {
        turnEnd?.refresh(false, catchupOwed)
        catchupOwed = false
      }
      if (phase === 'armed') observe(launch())
    })
    return active
  }

  function request(event, background) {
    if (closed()) return
    move(event)
    if (active) return active
    const pass = launch()
    if (background) observe(pass)
    return pass
  }

  function kick() {
    if (closed()) return stopped()
    const busy = Boolean(active)
    request('kick', true)
    return busy ? { ok: true, coalesced: true } : { ok: true, kicked: true }
  }

  function start({ intervalMs = defaultIntervalMs, catchup = true, periodic = true } = {}) {
    if (timer !== undefined || eventOnly || phase === 'draining' || starting) return
    move('start')
    // An already-reserved sweep includes reconciliation. A new sweep must
    // join startup rather than overlapping a second reconciliation.
    if (catchup && !active) {
      starting = Promise.resolve().then(() => {
        if (!closed()) return startup({ periodic })
      }).catch(error => {
        log.error?.(`workflow-execution: startup reconcile failed: ${error?.message ?? error}`)
      }).finally(() => {
        starting = undefined
        if (eventOnly) turnEnd?.refresh(false, true)
      })
    }
    if (!periodic) {
      eventOnly = true
      catchupOwed = catchupOwed || Boolean(catchup && active)
      turnEnd?.start(armReadback)
      return
    }
    timer = setInterval(() => { request('tick', true) }, intervalMs)
    timer.unref?.()
    log.log?.(`workflow-execution: poll loop armed (intervalMs=${intervalMs})`)
  }

  async function stop() {
    move('stop')
    if (timer !== undefined) {
      if (eventOnly) clearTimeout(timer)
      else clearInterval(timer)
      timer = deadline = undefined
    }
    eventOnly = false
    // Await direct polls, interval ticks and the catch-up. The caller of a
    // direct poll retains its own rejection; background failures are logged.
    await Promise.allSettled([active, starting, turnEnd?.stop()].filter(Boolean))
  }

  return { pollOnce: () => request('tick', false) ?? Promise.resolve(stopped()), kick, start, stop }
}
