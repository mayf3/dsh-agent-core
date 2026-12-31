/** Disposable, loopback-only process harness. Do not import user settings or print child streams. */
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, lstatSync, mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createServer, request } from 'node:https'
import { randomUUID } from 'node:crypto'
import { check, hashBytes, TraceError } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { createPrivate, privateDirectory } from '../../packages/production-runtime/src/workflow/trace-source/storage.js'

export const coreRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
export const cleanPath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'

export function safePosition(error) {
  return {
    code: error instanceof TraceError && /^[A-Z_]{3,60}$/.test(error.code) ? error.code : 'INTERRUPTED',
    where: (error?.stack ?? '').split('\n').slice(1).map(line =>
      line.match(/\/([\w-]+\.m?js:\d+):\d+\)?$/)?.[1]).filter(Boolean).slice(0, 5),
  }
}

export async function deadline(promise, ms = 60_000) {
  let timer
  try {
    return await Promise.race([promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new TraceError('TIMEOUT')), ms) })])
  } finally { clearTimeout(timer) }
}

export function laboratory() {
  check(typeof process.getuid === 'function' && process.getuid() !== 0, 'RESTRICTED')
  const parent = realpathSync(tmpdir())
  const dir = privateDirectory(mkdtempSync(join(parent, 'wti-')))
  const original = lstatSync(dir)
  const cleanups = []
  const id = randomUUID()
  const home = createPrivate(join(dir, 'home'))
  const environment = Object.freeze({ HOME: home, TMPDIR: dir, PATH: cleanPath, LANG: 'C', LC_ALL: 'C' })
  return {
    dir, id, environment,
    context: { tenantId: 'lab-' + id, environmentId: 'isolated-' + randomUUID(), channelId: randomUUID(),
      purpose: 'workflow-debug', recipient: 'managed-reader', authEpoch: randomUUID(), runId: id },
    add(cleanup) { cleanups.push(cleanup) },
    async cleanup() {
      const errors = []
      for (const fn of cleanups.splice(0).reverse()) {
        try { await fn() } catch (error) { errors.push(safePosition(error)) }
      }
      const stat = lstatSync(privateDirectory(dir))
      check(stat.ino === original.ino && stat.dev === original.dev)
      if (errors.length) {
        const failure = new TraceError('CLEANUP_UNPROVEN')
        failure.causes = errors
        throw failure
      }
      rmSync(dir, { recursive: true })
    },
  }
}

export function revision(cwd) {
  return execFileSync('git', ['--no-optional-locks', 'rev-parse', 'HEAD'],
    { cwd, encoding: 'utf8', stdio: 'pipe', env: { PATH: cleanPath } }).trim()
}

export function launch(lab, { cwd, executable, args, stdio, env = lab.environment }) {
  const child = spawn(executable, args, { cwd, stdio, env, shell: false })
  child.stdin?.on('error', () => {})
  child.stderr?.resume()
  const result = new Promise(resolve => {
    child.once('error', () => resolve(-1))
    child.once('exit', code => resolve(code))
  })
  const alive = () => child.pid && child.exitCode === null && child.signalCode === null
  lab.add(async () => {
    if (alive()) {
      child.stdin?.end()
      child.stdio[3]?.end()
      try { await deadline(result, 10_000) } catch {
        if (alive()) child.kill('SIGTERM')
      }
    }
    await deadline(result, 15_000)
    check(!alive(), 'CLEANUP_UNPROVEN')
  })
  return { child, result, alive }
}

export function mailbox(stream) {
  const lines = createInterface({ input: stream, crlfDelay: Infinity })[Symbol.asyncIterator]()
  return async (ms = 60_000) => {
    const { done, value } = await deadline(lines.next(), ms)
    check(!done && value.length <= 8 * 1024 * 1024, 'INTERRUPTED')
    return JSON.parse(value)
  }
}

/** Pin the descriptors for the whole epoch. A process that outlives its
 * channel may be stopped, but must never be used as a release witness. */
export function connected(alive,{duplex = [],read = [],write = []}) {
  const inputs = [...duplex,...read]
  const outputs = [...duplex,...write]
  let failed = false
  const lose = () => { failed = true }
  for (const fd of new Set([...inputs,...outputs])) {
    fd.once('close',lose)
    fd.on('error',lose)
    if (inputs.includes(fd)) fd.once('end',lose)
    if (outputs.includes(fd)) fd.once('finish',lose)
  }
  return () => {
    const lost = fd => fd.destroyed || fd.closed || fd.errored
    failed ||= !alive() || inputs.some(fd => lost(fd) || !fd.readable || fd.readableEnded) ||
      outputs.some(fd => lost(fd) || !fd.writable || fd.writableEnded)
    return !failed
  }
}

export function tell(fd, value) {
  check(!fd.destroyed && fd.writable, 'INTERRUPTED')
  fd.write(JSON.stringify(value) + '\n')
}

export function privateOrigin(origin) {
  const url = new URL(origin)
  check(url.protocol === 'https:' && url.hostname === '127.0.0.1' && url.origin === origin
    && Number(url.port) > 1024 && ![4001, 8989].includes(Number(url.port)), 'UNFENCED_ROUTE')
  return origin
}

/** TLS trust restricted to the ephemeral CA, with no proxy, resolver or redirect fallback. */
export function tlsFetch(origin, caFile, paths) {
  privateOrigin(origin)
  const ca = readFileSync(caFile)
  return async (url, { signal, headers = {}, method = 'GET', body } = {}) => {
    check(paths.includes(url.slice(origin.length)) && url.startsWith(origin + '/'), 'UNFENCED_ROUTE')
    if (body !== undefined) headers = { ...headers, 'Content-Length': Buffer.byteLength(body) }
    return new Promise((resolve, reject) => {
      const req = request(url, { ca, method, signal, headers, rejectUnauthorized: true,
        minVersion: 'TLSv1.2', agent: false }, res => {
        const data = []
        let length = 0
        res.on('data', item => {
          length += item.length
          if (length > 1024 * 1024) res.destroy(new TraceError('RESOURCE_LIMIT'))
          else data.push(item)
        })
        res.on('error', reject)
        res.on('end', () => {
          if (!res.complete || (res.statusCode >= 300 && res.statusCode < 400)) return reject(new TraceError('INTERRUPTED'))
          resolve(new Response(Buffer.concat(data), { status: res.statusCode, headers: res.headers }))
        })
      })
      req.on('error', reject)
      req.end(body)
    })
  }
}

export async function serveTLS(lab, name, handler) {
  const dir = createPrivate(join(lab.dir, name))
  const caFile = join(dir, 'tls.pem')
  const keyFile = join(dir, 'key.pem')
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-x509', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'basicConstraints=critical,CA:FALSE',
    '-addext', 'extendedKeyUsage=serverAuth', '-keyout', keyFile, '-out', caFile],
  { env: lab.environment, cwd: dir, stdio: 'ignore' })
  const server = createServer({ cert: readFileSync(caFile), key: readFileSync(keyFile), minVersion: 'TLSv1.2' }, (req, res) => {
    res.on('error', () => {})
    res.setHeader('Cache-Control', 'no-store')
    Promise.resolve().then(() => handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(503)
      res.end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  lab.add(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return { origin: privateOrigin('https://127.0.0.1:' + server.address().port), caFile,
    active:() => server.listening, caDigest: hashBytes(readFileSync(caFile)) }
}
