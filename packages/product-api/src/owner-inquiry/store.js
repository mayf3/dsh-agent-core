import {
  closeSync, constants, fsyncSync, lstatSync, openSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createHmac, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { loadConfig, privateDirectory, readPrivate } from './config.js'
import { deny, digest, hex } from './protocol.js'

function present(file) {
  return Boolean(lstatSync(file, { throwIfNoEntry: false }))
}

function flushDirectory(dir) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

// Write-once records. A partial file after a crash blocks admission and cannot
// produce a verified answer. The live service never creates an empty store.
function install(file, value) {
  privateDirectory(dirname(file))
  const fd = openSync(file, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(value))
    fsyncSync(fd)
  } finally { closeSync(fd) }
  flushDirectory(dirname(file))
}

function paths({ storeDir, configFile }) {
  const authorityDir = dirname(configFile)
  privateDirectory(authorityDir)
  privateDirectory(storeDir)
  if (authorityDir === storeDir || authorityDir.startsWith(storeDir + '/')) deny()
  return {
    issued: join(authorityDir, '.owner-inquiry-issued'),
    consumed: join(authorityDir, '.owner-inquiry-consumed'),
    ticket: join(storeDir, 'inquiry.ready'), reservation: join(storeDir, 'inquiry.reserved'),
    answer: join(storeDir, 'inquiry.result'), seal: join(storeDir, 'inquiry.seal'),
  }
}

function identity(path) {
  const { dev, ino, birthtimeNs, ctimeNs } = lstatSync(path, { bigint: true })
  return digest([dev, ino, birthtimeNs, ctimeNs].map(String))
}

// Offline provisioning only. One pair of private directories for one approval.
// Keep the authority witness outside store backups. Pin the *original* ticket
// inode and change time so a copied pre-admission snapshot cannot grant a send.
export function initializeOwnerInquiryStore(options) {
  const config = loadConfig(options.configFile)
  const p = paths(options)
  if (config.operations.length !== 3 || config.expires_at <= Date.now()
      || present(p.issued) || present(p.consumed) || readdirSync(options.storeDir).length) deny()
  const ticket = { authorization: config, nonce: randomBytes(32).toString('hex') }
  install(p.ticket, ticket)
  install(p.issued, {
    pin: config.pin, resultUntil: config.result_until, store: digest(options.storeDir),
    ticket: digest(ticket), original: identity(p.ticket),
  })
}

// Both names are one-use. rename of the sole pre-existing inode serializes
// contenders across processes. A crash between the two durable moves leaves
// the pair inconsistent, permanently fenced, with no target-side call.
function consume(source, destination) {
  if (present(destination)) deny(409, 'ALREADY_RESERVED')
  renameSync(source, destination)
  flushDirectory(dirname(source))
}

// Verify the independent approval first. A replacement service or grant must
// not receive even an UNKNOWN correlation for the previous authorization.
export function verifyScope(options, config) {
  const p = paths(options)
  const witness = readPrivate(present(p.consumed) ? p.consumed : p.issued)
  if (witness.pin !== config.pin || witness.store !== digest(options.storeDir)) deny(403, 'NO_ACCESS')
}

export function inspect(options, config) {
  const p = paths(options)
  const used = present(p.consumed)
  if (used === present(p.issued) || used !== present(p.reservation) || used === present(p.ticket)) deny()
  const anchor = readPrivate(used ? p.consumed : p.issued)
  const ticket = readPrivate(used ? p.reservation : p.ticket)
  if (anchor.store !== digest(options.storeDir) || anchor.pin !== config.pin || anchor.resultUntil !== config.result_until
      || anchor.ticket !== digest(ticket) || ticket.authorization.pin !== anchor.pin || !hex(ticket.nonce)) deny()
  if (!used && (anchor.original !== identity(p.ticket) || present(p.answer) || present(p.seal))) deny()
  const tag = (...fields) => createHmac('sha256', Buffer.from(ticket.nonce, 'hex'))
    .update(JSON.stringify([config.pin, ...fields])).digest('hex')
  return { used, tag, targetHandle: tag('target') }
}

export function reserve(options) {
  const p = paths(options)
  consume(p.issued, p.consumed)
  consume(p.ticket, p.reservation)
}

// Readback requires an independently committed seal. Never acknowledge an
// executor reply or publish a page before both writes and directory fsyncs.
export function commitResult(options, tag, result) {
  const p = paths(options)
  install(p.answer, result)
  install(p.seal, { mac: tag('answer', result) })
}

export function readResult(options, tag) {
  const p = paths(options)
  const result = readPrivate(p.answer, 524288)
  if (readPrivate(p.seal).mac !== tag('answer', result)) deny()
  return result
}

// The independent consumed witness (only hashes and cutoff) outlives payloads.
// No credentials, approved message, native journal or raw session are stored.
export function retireExpired(options, now) {
  const p = paths(options)
  const witness = readPrivate(present(p.consumed) ? p.consumed : p.issued)
  if (witness.store !== digest(options.storeDir)) deny()
  if (!Number.isSafeInteger(witness.resultUntil) || witness.resultUntil <= 0 || now < witness.resultUntil) return
  let changed = false
  for (const file of [p.answer, p.seal, p.reservation, p.ticket]) {
    if (present(file)) {
      unlinkSync(file)
      changed = true
    }
  }
  if (changed) flushDirectory(options.storeDir)
}
