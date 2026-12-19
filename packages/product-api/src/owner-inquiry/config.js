import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { resolveTrustedNativeToolPolicy } from '../../../agent-provisioning/src/trusted-native-tool-policy.js'
import { agentId, deny, digest, exact, hex, requestId, strictObject } from './protocol.js'
import { bindIssuerCA, LOCAL_ISSUER_ORIGIN } from './issuer-tls.js'

const immutable = [
  'version', 'issuer', 'auth_origin', 'jwks_url', 'subject_id', 'client_id',
  'grant_id', 'revision', 'principal_id', 'agent_id', 'request_id',
  'task_scope_sha256', 'message_sha256', 'expires_at', 'result_until',
]
const uuid = value => typeof value === 'string'
  && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
const positive = value => Number.isSafeInteger(value) && value > 0

export function privateDirectory(path) {
  if (!isAbsolute(path) || realpathSync(path) !== path) deny()
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) deny()
}

function readPrivateBytes(file, maxBytes) {
  privateDirectory(dirname(file))
  const before = lstatSync(file)
  if (!before.isFile()) deny()
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.size > maxBytes
        || stat.ino !== before.ino || stat.dev !== before.dev || (stat.mode & 0o7777) !== 0o600) deny()
    const bytes = readFileSync(fd)
    if (bytes.length !== stat.size) deny()
    return bytes
  } finally { closeSync(fd) }
}

export function readPrivate(file, maxBytes = 16384) {
  return strictObject(readPrivateBytes(file, maxBytes))
}

function validate(config) {
  if (!exact(config, [...immutable, 'enabled', 'operations']) || config.version !== 1
      || typeof config.enabled !== 'boolean' || config.issuer !== 'auth-service'
      || typeof config.auth_origin !== 'string' || new URL(config.auth_origin).protocol !== 'https:'
      || new URL(config.auth_origin).origin !== config.auth_origin
      || config.jwks_url !== config.auth_origin + '/.well-known/jwks.json'
      || !uuid(config.subject_id) || !uuid(config.principal_id) || config.subject_id === config.principal_id
      || typeof config.client_id !== 'string' || !/^[a-zA-Z0-9_.-]{1,256}$/.test(config.client_id)
      || !uuid(config.grant_id) || !positive(config.revision)
      || !agentId(config.agent_id) || !requestId(config.request_id)
      || !hex(config.task_scope_sha256) || !hex(config.message_sha256)
      || !positive(config.expires_at) || !positive(config.result_until) || config.result_until <= config.expires_at
      || !['["resolve","send","result"]', '["result"]'].includes(JSON.stringify(config.operations))) deny()
  const { policyDigest } = resolveTrustedNativeToolPolicy({
    version: 1, agentId: config.agent_id, mode: 'native-allowlist', allowedCalls: [],
  }, config.agent_id)
  const pin = digest([policyDigest, ...immutable.map(key => config[key])])
  return { ...config, policyDigest, pin }
}

export function loadConfig(file) {
  let config
  try {
    config = validate(readPrivate(file))
    if (config.auth_origin === LOCAL_ISSUER_ORIGIN) {
      bindIssuerCA(config, readPrivateBytes(join(dirname(file), 'issuer-ca.pem'), 16384))
    }
  } catch { deny(503, 'NOT_PROVISIONED') }
  if (!config.enabled) deny(403, 'NO_ACCESS')
  return config
}
