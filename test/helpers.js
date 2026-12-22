const b4a = require('b4a')
const crypto = require('hypercore-crypto')

const LanSwarm = require('..')
const { createNetwork } = require('../mock')

// Shared topic all test swarms tune to.
const TOPIC = crypto.hash(b4a.from('lan-swarm-test'))
const OTHER = crypto.hash(b4a.from('lan-swarm-other'))

function createSwarm(t, net, { bonjour, ...opts } = {}) {
  const lan = new LanSwarm({
    bonjour: bonjour !== undefined ? bonjour : net.bonjour(),
    keyPair: crypto.keyPair(),
    topic: TOPIC,
    ...opts
  })
  t.teardown(() => lan.close())
  return lan
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function once(emitter, event) {
  return new Promise((resolve) => emitter.once(event, resolve))
}

// Poll with a live timer: the links' timers are unref'd, so waiting purely on
// 'update' events lets the loop empty and trips brittle's deadlock detector.
async function until(fn) {
  while (!fn()) await sleep(10)
}

function link(lan) {
  return lan.connections.values().next().value
}

// Settle until both ends hold one live link.
async function linked(a, b) {
  while (true) {
    await sleep(10)
    const ca = link(a)
    const cb = link(b)
    if (a.connections.size === 1 && b.connections.size === 1 && !ca.destroyed && !cb.destroyed) {
      return [ca, cb]
    }
  }
}

// The name a swarm advertises on the network.
function advertised(net, lan) {
  if (lan._socket === null) return null
  for (const service of net.services.values()) {
    if (service.port === lan._socket.address().port) return service
  }
  return null
}

module.exports = {
  TOPIC,
  OTHER,
  createNetwork,
  createSwarm,
  sleep,
  once,
  until,
  link,
  linked,
  advertised
}
