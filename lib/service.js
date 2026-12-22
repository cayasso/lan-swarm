const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const UDX = require('udx-native')
const { NS } = require('./topic')

// A name is a fresh nonce and its MAC under the topic key, in hex, so browsers
// drop foreign names before resolving them.

const NONCE = 8
const MAC = 16
const NAME = /^[0-9a-f]{48}$/

exports.NONCE = NONCE

exports.create = function create(key) {
  const nonce = crypto.randomBytes(NONCE)
  return { nonce, name: b4a.toString(b4a.concat([nonce, mac(key, nonce)]), 'hex') }
}

exports.matches = function matches(name, key) {
  return exports.match(name, key) !== null
}

// The nonce of a name made under this key, otherwise null.
exports.match = function match(name, key) {
  if (typeof name !== 'string' || !NAME.test(name)) return null
  const raw = b4a.from(name, 'hex')
  const nonce = raw.subarray(0, NONCE)
  return b4a.equals(raw.subarray(NONCE), mac(key, nonce)) ? nonce : null
}

// A service bare-bonjour found, as a peer to dial, or null when it is not ours
// or has nowhere to dial. bare-bonjour keeps only private and link-local
// addresses.
exports.parse = function parse(service, key) {
  if (typeof service !== 'object' || service === null) return null

  const nonce = exports.match(service.name, key)
  if (nonce === null) return null

  const { port, addresses } = service
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (!Array.isArray(addresses)) return null

  // ponytail: IPv4 only, the links run on a socket bound to 0.0.0.0. Bind a
  // second one on '::' if IPv6-only networks matter.
  let host = null
  let alternate = null
  for (const address of addresses) {
    if (typeof address !== 'string' || !UDX.isIPv4(address) || host === address) continue
    if (host !== null) {
      alternate = address
      break
    }
    host = address
  }
  if (host === null) return null

  return { nonce, id: service.name.slice(0, NONCE * 2), host, port, alternate }
}

function mac(key, nonce) {
  return crypto.hash([key, NS.NAME, nonce]).subarray(0, MAC)
}
