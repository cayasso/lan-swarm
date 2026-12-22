const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { NS } = require('./topic')

// Sent as we dial, so that a peer which hasn't found us yet dials back. Only a
// device with the topic can make one, and only for the receiver's nonce. The
// dial back goes to the address Bonjour gave, never to the sender's.

// 'lsk3', the sender's 8-byte nonce, then a 16-byte MAC
const MAGIC = b4a.from('lsk3')
const SIZE = 28

exports.encode = function encode(key, from, to) {
  return b4a.concat([MAGIC, from, mac(key, from, to)])
}

// The sender's nonce of a knock sent to `to` under this key, otherwise null.
exports.decode = function decode(data, key, to) {
  if (!b4a.isBuffer(data) || data.byteLength !== SIZE) return null
  if (!b4a.equals(data.subarray(0, 4), MAGIC)) return null

  const from = data.subarray(4, 12)
  return b4a.equals(data.subarray(12), mac(key, from, to)) ? from : null
}

function mac(key, from, to) {
  return crypto.hash([key, NS.KNOCK, from, to]).subarray(0, 16)
}
