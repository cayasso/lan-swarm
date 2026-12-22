const b4a = require('b4a')
const crypto = require('hypercore-crypto')

// Everything secret about a topic comes from one key, made from the tag and
// the topic and never sent: the service names, the knocks, the stream ids and
// the topic proofs.

const [NS_KEY, NS_NAME, NS_KNOCK, NS_STREAM, NS_INITIATOR, NS_RESPONDER] = crypto.namespace(
  'lan-swarm',
  6
)

exports.NS = { NAME: NS_NAME, KNOCK: NS_KNOCK }

exports.key = function key(tag, topic) {
  return crypto.hash([NS_KEY, b4a.from(tag), topic])
}

// Outsiders who see both nonces still can't aim a packet at a link.
exports.streamId = function streamId(key, from, to) {
  return b4a.readUInt32LE(crypto.hash([key, NS_STREAM, from, to]), 0)
}

// The first message on a link, bound to its handshake and the sender's side,
// so it can be neither replayed nor reflected.
exports.proof = function proof(key, handshakeHash, isInitiator) {
  return crypto.hash([key, isInitiator ? NS_INITIATOR : NS_RESPONDER, handshakeHash])
}
