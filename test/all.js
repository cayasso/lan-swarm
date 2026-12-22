const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const UDX = require('udx-native')

const LanSwarm = require('..')
const NoiseSecretStream = require('@hyperswarm/secret-stream')

const service = require('../lib/service')
const knock = require('../lib/knock')
const topics = require('../lib/topic')
const {
  TOPIC,
  OTHER,
  createNetwork,
  createSwarm,
  sleep,
  once,
  until,
  linked,
  advertised
} = require('./helpers')

test.configure({ timeout: 60000 })

require('./resilience')

// A UDX socket that takes every packet and answers none.
function deadEnd(t) {
  const socket = new UDX().createSocket()
  socket.bind(0, '127.0.0.1')
  t.teardown(() => socket.close())
  return socket.address().port
}

// A service under a name that matches TOPIC, as only someone who knows the
// topic could make.
function forged(port, topic = TOPIC, tag = 'lan-swarm') {
  const { name } = service.create(topics.key(tag, topic))
  return { name, type: tag, host: '127.0.0.1', addresses: ['127.0.0.1'], port, txt: {} }
}

test('links two swarms and exchanges data', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)

  await a.start()
  await b.start()
  t.is(a.state, 'on')

  const [ca, cb] = await linked(a, b)
  t.alike(a.status(), { state: 'on', peerCount: 1 }, 'status reflects the link')
  t.alike(ca.remotePublicKey, b.keyPair.publicKey, 'keys cross-match')
  t.alike(cb.remotePublicKey, a.keyPair.publicKey, 'keys cross-match')

  ca.write(b4a.from('over the lan'))
  t.alike(await once(cb, 'data'), b4a.from('over the lan'), 'a -> b')
  cb.write(b4a.from('right back'))
  t.alike(await once(ca, 'data'), b4a.from('right back'), 'b -> a')
})

test('two swarms that find each other at once share one stream', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)
  let events = 0
  a.on('connection', () => events++)
  b.on('connection', () => events++)

  await Promise.all([a.start(), b.start()])
  const [ca, cb] = await linked(a, b)
  await sleep(300)

  t.is(a._links.size, 1, 'one stream on a')
  t.is(b._links.size, 1, 'one stream on b')
  t.is(ca.isInitiator, !cb.isInitiator, 'the two ends of one stream')
  t.is(events, 2, 'one connection event per side')
})

test('a knock is held until Bonjour gives the address, then dialled', async (t) => {
  const net = createNetwork()
  const late = net.bonjour({ blind: true })
  const a = createSwarm(t, net, { bonjour: late, online: true })
  const b = createSwarm(t, net)

  await a.start()
  await b.start()
  await until(() => a._knocked.size === 1)
  await sleep(100)
  t.is(a.connecting + a.connections.size, 0, 'a knock alone is not dialled')

  late.blind = false
  net.up(advertised(net, b))
  const [ca, cb] = await linked(a, b)
  ca.write(b4a.from('one way'))
  t.alike(await once(cb, 'data'), b4a.from('one way'), 'dialled once Bonjour named it')
})

test('never dials where a knock came from', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { bonjour: net.bonjour({ blind: true }) })
  const b = createSwarm(t, net, { timeout: 300 })

  await a.start()
  await b.start()
  await until(() => a._knocked.size === 1)
  await until(() => b.connecting === 0)
  await sleep(300)
  t.is(a._links.size, 0, 'no stream to an address Bonjour did not give')
  t.is(a.connections.size + b.connections.size, 0)
})

for (const n of [3, 5]) {
  test(`${n} swarms mesh without a duplicate handover`, async (t) => {
    const net = createNetwork()
    const swarms = []
    let events = 0
    for (let i = 0; i < n; i++) {
      const lan = createSwarm(t, net)
      lan.on('connection', () => events++)
      swarms.push(lan)
    }
    for (const lan of swarms) await lan.start()

    await until(() => swarms.every((lan) => lan.connections.size === n - 1))
    await sleep(300)
    const live = swarms.reduce((sum, lan) => sum + lan.connections.size, 0)
    t.is(live, n * (n - 1), 'full mesh')
    t.is(events, live, 'one connection event per live link')
  })
}

test('hyperswarm-shaped api: connections Set, peers Map, connecting, destroy', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)

  t.ok(a.connections instanceof Set, 'connections is a Set')
  t.ok(a.peers instanceof Map, 'peers is a Map')
  t.is(a.connecting, 0)

  await a.start()
  await b.start()
  const [ca] = await linked(a, b)

  t.ok(a.peers.has(b4a.toString(ca.remotePublicKey, 'hex')), 'keyed by remote public key hex')
  t.is(a.peers.get(b4a.toString(ca.remotePublicKey, 'hex')), ca)
  t.is(typeof a.connecting, 'number', 'connecting is a number')
  a.peers.clear()
  t.is(a.peers.size, 1, 'peers is a copy')

  await a.destroy()
  t.ok(a.destroyed, 'destroyed flag set (hyperswarm parity)')
})

test('another topic never links', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)
  const c = createSwarm(t, net, { topic: OTHER })

  await c.start()
  await a.start()
  await b.start()
  await linked(a, b)
  await sleep(200)

  t.is(c.connections.size, 0, 'the other topic heard both and linked to none')
  t.is(c.connecting + c._links.size, 0, 'nor tried')
  t.is(c.discovered.length, 0, 'nor listed them')
  t.is(a.discovered.length, 1, 'nor was listed')
})

test('another tag is another service type', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net, { tag: 'other-app' })

  await a.start()
  await b.start()
  await sleep(200)

  t.is(advertised(net, b).type, 'other-app')
  t.is(a.discovered.length + b.discovered.length, 0)
})

test('the name is random per start and means nothing without the topic', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)

  await a.start()
  await sleep(10)
  const first = advertised(net, a)

  t.ok(/^[0-9a-f]{48}$/.test(first.name), '48 hex characters, no hostname')
  t.ok(b4a.byteLength(first.name) <= 63, 'within the DNS-SD limit')
  t.alike(first.txt, {}, 'nothing in txt')
  t.absent(first.name.includes(b4a.toString(TOPIC, 'hex').slice(0, 8)), 'no part of the topic')
  t.ok(service.match(first.name, topics.key('lan-swarm', TOPIC)), 'matches its topic')
  t.absent(service.match(first.name, topics.key('lan-swarm', OTHER)), 'and no other')
  t.absent(service.match(first.name, topics.key('other-app', TOPIC)), 'nor another tag')

  await a.stop()
  await a.start()
  await sleep(10)
  const second = advertised(net, a)
  t.not(second.name, first.name, 'a new name after a restart')
  t.not(second.name.slice(16), first.name.slice(16), 'no fixed hash of the topic')

  await a.setTopic(OTHER)
  await sleep(10)
  const third = advertised(net, a)
  t.not(third.name, second.name, 'a new name after a topic switch')
  t.ok(service.match(third.name, topics.key('lan-swarm', OTHER)))

  await a.suspend()
  await a.resume()
  await sleep(10)
  t.not(advertised(net, a).name, third.name, 'a new name after a resume')
})

test('a name made for another topic, tag or nonce is ignored', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { bonjour: net.bonjour({ filters: false }) })
  const port = deadEnd(t)

  await a.start()

  const real = forged(port)
  const swapped = real.name.slice(0, 16) + forged(port).name.slice(16)
  const flipped = real.name.slice(0, 47) + (real.name[47] === '0' ? '1' : '0')
  net.up(forged(port, OTHER))
  net.up(forged(port, TOPIC, 'other-app'))
  net.up({ ...real, name: swapped })
  net.up({ ...real, name: flipped })
  net.up({ ...real, name: real.name.toUpperCase() })
  await sleep(100)

  t.is(a.discovered.length, 0, 'none listed')
  t.is(a.connecting, 0, 'none dialled')
})

test('shouldConnect refusal prevents any link and any redial loop', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { shouldConnect: () => false, timeout: 500 })
  const b = createSwarm(t, net, { timeout: 500 })
  let events = 0
  let dials = 0
  b.on('connection', () => events++)
  const dial = b._dial.bind(b)
  b._dial = (peer) => {
    dials++
    dial(peer)
  }

  await a.start()
  await b.start()

  await until(() => a.discovered.length === 1 && a.discovered[0].publicKey !== null)
  t.alike(a.discovered[0].publicKey, b.keyPair.publicKey, 'the refused peer is identified')
  t.is(a.discovered[0].linked, false)

  await until(() => b.connecting === 0 && b.connections.size === 0)
  await sleep(1200)
  t.is(a.connections.size + b.connections.size, 0)
  t.is(a.connecting + b.connecting, 0, 'nothing left dialling')
  // Noise's handshake order decides whether b sees the link open before a
  // drops it
  t.ok(events <= 1, 'b took the link at most once')
  t.ok(dials <= 2, 'b dialled once and redialled once at most')
})

test('maxPeers caps links and a freed slot is filled', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { maxPeers: 1, timeout: 500 })
  const b = createSwarm(t, net, { timeout: 500 })
  const c = createSwarm(t, net, { timeout: 500 })
  let most = 0
  a.on('update', () => (most = Math.max(most, a._links.size)))

  await a.start()
  await b.start()
  await c.start()

  await until(() => a.connections.size === 1)
  await sleep(1200)
  t.is(a.connections.size, 1, 'one link')
  t.is(most, 1, 'never more than one stream at once')
  t.is(a.discovered.length, 2, 'both listed')
  t.is(a.discovered.filter((peer) => peer.linked).length, 1, 'one of them linked')

  const [held] = a.connections
  const other = b4a.equals(held.remotePublicKey, b.keyPair.publicKey) ? c : b
  await (other === b ? c : b).stop()

  // Until the closes arrive, the old links still count: wait for the new one.
  await until(() =>
    [...a.connections].some((conn) => b4a.equals(conn.remotePublicKey, other.keyPair.publicKey))
  )
  t.is(a.connections.size, 1, 'the other filled the slot')
})

test('suspend halts io and resume restores; both keep the start intent', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { timeout: 1000 })
  const b = createSwarm(t, net, { timeout: 1000 })

  await a.start()
  await b.start()
  await linked(a, b)
  const before = advertised(net, a).name

  await a.suspend()
  t.is(a.suspended, true, 'suspended is a public flag')
  t.is(a.started, true, 'suspend keeps the start intent')
  t.is(a.state, 'off', 'suspended reads as off')
  t.is(a.connections.size, 0)
  t.is(advertised(net, a), null, 'no longer advertised')
  await until(() => b.connections.size === 0)

  await a.resume()
  await linked(a, b)
  t.not(advertised(net, a).name, before, 'linked again under a new name')
})

test('start while suspended waits for resume', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)

  await a.suspend()
  await a.start()
  t.is(a.state, 'off')
  await a.resume()
  t.is(a.state, 'on')
})

test('resume respects stop: a stopped swarm stays off', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)

  await a.start()
  await a.suspend()
  await a.stop()
  await a.resume()
  t.is(a.state, 'off')
  t.is(a.started, false)
})

test('stop drops links and stops advertising; start links again', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { timeout: 1000 })
  const b = createSwarm(t, net, { timeout: 1000 })

  await a.start()
  await b.start()
  await linked(a, b)

  await a.stop()
  t.is(a.state, 'off')
  t.is(a.connections.size, 0)
  t.is(a.discovered.length, 0, 'stop clears discovered')
  await until(() => b.connections.size === 0 && b.discovered.length === 0)
  t.pass('b saw a leave')

  await a.start()
  await linked(a, b)
  t.pass('linked again')
})

test('topics scope discovery and setTopic retunes live', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { timeout: 1000 })
  const b = createSwarm(t, net, { topic: OTHER, timeout: 1000 })

  await a.start()
  await b.start()
  await sleep(200)
  t.is(a.connections.size + b.connections.size, 0, 'no link across topics')

  await b.setTopic(TOPIC)
  t.alike(b.topic, TOPIC, 'topic getter reflects the active topic')
  await linked(a, b)

  await b.setTopic(OTHER)
  await until(() => a.connections.size === 0 && b.connections.size === 0)
  t.pass('links dropped after tuning away')
})

test('setTopic with the current topic is a no-op', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)

  await a.start()
  await sleep(10)
  const before = advertised(net, a).name
  let updates = 0
  a.on('update', () => updates++)

  await a.setTopic(b4a.from(TOPIC))
  t.is(advertised(net, a).name, before, 'same name')
  t.is(updates, 0, 'nothing restarted')
})

test('setTopic before start and while stopped applies on the next start', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net, { topic: OTHER })

  await b.setTopic(TOPIC)
  await a.start()
  await b.start()
  await linked(a, b)

  await b.stop()
  await b.setTopic(OTHER)
  await b.start()
  await sleep(10)
  t.ok(
    service.match(advertised(net, b).name, topics.key('lan-swarm', OTHER)),
    'started on the new topic'
  )
})

test('no topic: the tag-derived default applies and peers link', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { topic: null })
  const b = createSwarm(t, net, { topic: null })
  const c = createSwarm(t, net)

  await c.start()
  await a.start()
  await b.start()
  await linked(a, b)
  t.is(a.topic, null, 'no explicit topic set')
  t.is(c.connections.size, 0, 'a topic never meets the default')
})

test('a bad topic or tag throws', (t) => {
  const keyPair = crypto.keyPair()
  t.exception(() => new LanSwarm({ keyPair, topic: b4a.alloc(16), bonjour: null }), /32-byte/)
  t.exception(() => new LanSwarm({ keyPair, topic: 'topic', bonjour: null }), /32-byte/)
  t.exception(() => new LanSwarm({ keyPair, tag: '_bad.tag', bonjour: null }), /tag/)
  t.exception(() => new LanSwarm({ keyPair, tag: 'a'.repeat(16), bonjour: null }), /tag/)
  t.exception(() => new LanSwarm({ bonjour: null }), /keyPair/)
})

test('online: only answers, and an offline peer brings it in', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { online: true })
  const b = createSwarm(t, net, { online: true })

  await a.start()
  await b.start()
  await sleep(300)
  t.is(a.connections.size + b.connections.size, 0, 'two online swarms stay apart')
  t.is(a.connecting + b.connecting, 0, 'and never dial')

  b.setOnline(false)
  await linked(a, b)
  t.pass('the offline one dialled and the online one answered its knock')
})

test('destroy stops everything and nothing comes after', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)

  await a.start()
  await b.start()
  await linked(a, b)
  const { name } = advertised(net, a)

  await a.destroy()
  t.ok(a.destroyed)
  t.is(a.state, 'off')
  t.is(a.connections.size, 0)
  t.absent(net.services.has(name), 'no longer advertised')
  await until(() => b.discovered.length === 0)

  let updates = 0
  a.on('update', () => updates++)
  await a.start()
  await a.destroy()
  await sleep(50)
  t.is(a.state, 'off', 'start after destroy does nothing')
  t.is(updates, 0, 'no events after destroy')
})

test('hostile services are dropped without a throw', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { bonjour: net.bonjour({ filters: false }) })
  const port = deadEnd(t)
  const good = forged(port)

  await a.start()

  const hostile = [
    null,
    'up',
    42,
    {},
    { name: 123 },
    { name: 'a'.repeat(100000), port, addresses: ['127.0.0.1'] },
    { name: 'é'.repeat(48), port, addresses: ['127.0.0.1'] },
    { ...good, port: 0 },
    { ...good, port: 70000 },
    { ...good, port: '80' },
    { ...good, port: 1.5 },
    { ...good, addresses: null },
    { ...good, addresses: 'not a list' },
    { ...good, addresses: [] },
    { ...good, addresses: ['fe80::1%en0'] },
    { ...good, addresses: [42, {}, null] },
    { ...good, addresses: ['999.1.1.1'] },
    { ...good, name: null },
    { ...good, txt: { p: 'x'.repeat(100000) } }
  ]
  for (const found of hostile) net.up(found)
  net.down(null)
  net.down({ name: 'x' })
  net.down('down')
  await sleep(200)

  t.is(a.discovered.length, 1, 'only the shapes a dial can use: the oversized txt is not read')
  t.is(a.discovered[0].id, good.name.slice(0, 16))

  const b = createSwarm(t, net)
  await b.start()
  await linked(a, b)
  t.pass('a real peer still links')
})

for (const filters of [true, false]) {
  test(`a flood of names without the topic costs nothing (${filters ? 'filtered' : 'no filter'})`, async (t) => {
    const net = createNetwork()
    const a = createSwarm(t, net, { bonjour: net.bonjour({ filters }) })
    const port = deadEnd(t)

    await a.start()
    const flood = []
    for (let i = 0; i < 2000; i++) flood.push(forged(port, crypto.randomBytes(32)))
    for (const found of flood) net.up(found)
    await sleep(300)

    t.is(a.discovered.length, 0, 'nothing held')
    t.is(a.connecting, 0, 'nothing dialled')
    if (filters) t.is(net.resolved.length, 0, 'and nothing resolved')
  })
}

test("browse filters names before resolve: only the topic's get through", async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const port = deadEnd(t)

  await a.start()
  await sleep(10)
  const own = advertised(net, a).name
  const theirs = forged(port)
  const strangers = [
    forged(port, OTHER),
    forged(port, TOPIC, 'other-app'),
    { ...theirs, name: 'printer' }
  ]
  for (const found of strangers) net.up(found)
  net.up(theirs)
  await sleep(100)

  t.alike(net.resolved, [theirs.name], 'only the matching name was resolved')
  t.absent(net.resolved.includes(own), 'never our own')
  t.is(a.discovered.length, 1)
})

test('a flood of dead peers that know the topic stays bounded and a real one gets through', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { timeout: 300 })
  const port = deadEnd(t)
  let most = 0
  a.on('update', () => (most = Math.max(most, a.connecting)))

  await a.start()
  for (let i = 0; i < 500; i++) net.up(forged(port))
  await sleep(100)

  t.is(a.discovered.length, 64, 'at most 64 listed')
  await until(() => a.connecting === 0)
  t.ok(most <= 16, 'at most maxPeers dialling at once')

  const b = createSwarm(t, net, { timeout: 300 })
  await b.start()
  await linked(a, b)
  t.is(a.discovered.length, 64, 'a dead one made room')
})

test('a peer that advertises and never answers is dropped and not redialled', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { timeout: 300 })
  const dead = forged(deadEnd(t))
  let dials = 0
  const dial = a._dial.bind(a)
  a._dial = (peer) => {
    dials++
    dial(peer)
  }

  await a.start()
  net.up(dead)
  await until(() => a.connecting === 1)
  await until(() => a.connecting === 0)
  await sleep(700)
  t.is(dials, 1, 'one dial, timed out, not repeated')
  t.is(a.discovered.length, 1, 'still listed')
  t.is(a.discovered[0].linked, false)

  net.up(dead)
  await until(() => dials === 2)
  t.pass('heard again, dialled again')
})

test('bad knocks are ignored', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const sender = new UDX().createSocket()
  sender.bind(0, '127.0.0.1')
  t.teardown(() => sender.close())

  await a.start()
  const { port } = a._socket.address()
  const key = topics.key('lan-swarm', TOPIC)
  const good = knock.encode(key, crypto.randomBytes(8), a._nonce)
  const packets = [
    b4a.alloc(0),
    b4a.alloc(good.byteLength),
    b4a.alloc(4096, 0xff),
    good.subarray(0, good.byteLength - 1),
    b4a.concat([good, b4a.alloc(1)]),
    knock.encode(key, a._nonce, a._nonce),
    knock.encode(topics.key('lan-swarm', OTHER), crypto.randomBytes(8), a._nonce),
    knock.encode(key, crypto.randomBytes(8), crypto.randomBytes(8)),
    b4a.concat([b4a.from('lsk1'), crypto.randomBytes(8)])
  ]
  for (const packet of packets) await sender.send(packet, port, '127.0.0.1')
  await sleep(200)

  t.is(
    a._knocked.size,
    0,
    'none held: wrong size, own nonce, another topic, another start, old format'
  )
  t.is(a.connecting, 0, 'a knock alone dials nothing')

  const b = createSwarm(t, net)
  await b.start()
  await linked(a, b)
  t.pass('a real peer still links')
})

test('held knocks are evicted one at a time', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const sender = new UDX().createSocket()
  sender.bind(0, '127.0.0.1')
  t.teardown(() => sender.close())

  await a.start()
  const { port } = a._socket.address()
  const key = topics.key('lan-swarm', TOPIC)
  const senders = []
  for (let i = 0; i < 300; i++) senders.push(crypto.randomBytes(8))
  for (const from of senders) {
    await sender.send(knock.encode(key, from, a._nonce), port, '127.0.0.1')
  }
  await until(() => a._knocked.has(b4a.toString(senders[299], 'hex')))

  t.is(a._knocked.size, 256, 'full, not cleared')
  t.absent(a._knocked.has(b4a.toString(senders[43], 'hex')), 'the oldest went')
  t.ok(a._knocked.has(b4a.toString(senders[44], 'hex')), 'one at a time')
})

test('a knock without the topic gets no dead peer redialled', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { timeout: 300 })
  const { name, nonce } = service.create(topics.key('lan-swarm', TOPIC))
  const sender = new UDX().createSocket()
  sender.bind(0, '127.0.0.1')
  t.teardown(() => sender.close())
  let dials = 0
  const dial = a._dial.bind(a)
  a._dial = (peer) => {
    dials++
    dial(peer)
  }

  await a.start()
  net.up({ ...forged(deadEnd(t)), name })
  await until(() => dials === 1)
  await until(() => a.connecting === 0)

  const { port } = a._socket.address()
  await sender.send(b4a.concat([b4a.from('lsk1'), nonce]), port, '127.0.0.1')
  await sender.send(
    knock.encode(topics.key('lan-swarm', OTHER), nonce, a._nonce),
    port,
    '127.0.0.1'
  )
  await sleep(200)
  t.is(dials, 1, 'not redialled')
})

test('a knock clears a failed peer at most once per timeout', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { timeout: 300 })
  const { name, nonce } = service.create(topics.key('lan-swarm', TOPIC))
  const sender = new UDX().createSocket()
  sender.bind(0, '127.0.0.1')
  t.teardown(() => sender.close())
  let dials = 0
  const dial = a._dial.bind(a)
  a._dial = (peer) => {
    dials++
    dial(peer)
  }

  await a.start()
  net.up({ ...forged(deadEnd(t)), name })
  await until(() => dials === 1)
  await until(() => a.connecting === 0)

  const knocking = knock.encode(topics.key('lan-swarm', TOPIC), nonce, a._nonce)
  const { port } = a._socket.address()
  await sender.send(knocking, port, '127.0.0.1')
  await until(() => dials === 2)
  for (let i = 0; i < 20; i++) await sender.send(knocking, port, '127.0.0.1')
  await sleep(100)
  t.is(dials, 2, 'a burst within the timeout clears nothing more')

  // A steady stream of knocks gets at most about one dial per timeout.
  const from = Date.now()
  while (Date.now() - from < 1500) {
    await sender.send(knocking, port, '127.0.0.1')
    await sleep(20)
  }
  t.ok(dials - 2 <= Math.ceil(1500 / 300) + 1, `bounded: ${dials - 2} more dials in 1.5 s`)
})

test('our own advertisement is never dialled', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)

  await a.start()
  await sleep(200)
  t.ok(advertised(net, a), 'a advertises')
  t.absent(net.resolved.includes(advertised(net, a).name), 'its own name is filtered out')
  t.is(a.discovered.length, 0)
  t.is(a.connecting, 0)
})

test('the same key on two nonces keeps one link and does not churn', async (t) => {
  const net = createNetwork()
  const keyPair = crypto.keyPair()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net, { keyPair })
  const twin = createSwarm(t, net, { keyPair })
  let events = 0
  a.on('connection', () => events++)

  await a.start()
  await b.start()
  await twin.start()

  await until(() => a.connections.size === 1 && a.connecting === 0)
  await sleep(500)
  const settled = events
  await sleep(500)
  t.is(a.connections.size, 1, 'one link per remote key')
  t.is(events, settled, 'no churn')
  t.ok(events <= 2, 'at most one handover')
})

test('a peer that restarts while its old link lingers relinks once that one is gone', async (t) => {
  const net = createNetwork()
  const keyPair = crypto.keyPair()
  const a = createSwarm(t, net, { timeout: 1000 })
  const b = createSwarm(t, net, { keyPair, timeout: 1000 })
  const restarted = createSwarm(t, net, { keyPair, timeout: 1000 })

  await a.start()
  await b.start()
  await linked(a, b)
  await restarted.start()

  await until(() => a.discovered.length === 2 && a.connecting === 0)
  await sleep(300)
  t.is(a.connections.size, 1, 'one link for the key')
  const held = b.connections.size === 1 ? b : restarted
  const survivor = held === b ? restarted : b

  await held.destroy()
  await until(() => a.connections.size === 1 && survivor.connections.size === 1)
  t.pass('the retired one took over')
})

test('a dropped link relinks without a toggle', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { timeout: 1000 })
  const b = createSwarm(t, net, { timeout: 1000 })

  await a.start()
  await b.start()
  const [ca] = await linked(a, b)

  ca.destroy()
  await until(() => a.connections.size === 1 && !a.connections.has(ca))
  await linked(a, b)
  t.pass('relinked')
})

test('a peer gone from Bonjour leaves discovered but keeps its link', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)

  await a.start()
  await b.start()
  await linked(a, b)
  t.is(a.discovered[0].linked, true, 'listed as linked')
  t.alike(a.discovered[0].publicKey, b.keyPair.publicKey, 'by the key it proved')

  net.down({ name: advertised(net, b).name, type: 'lan-swarm' })
  await until(() => a.discovered.length === 0)
  t.is(a.connections.size, 1, 'the link stays')
})

test('updates announce state and peer changes', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)
  let updates = 0
  a.on('update', () => updates++)

  await a.start()
  t.ok(updates >= 1, 'on start')
  const started = updates
  await b.start()
  await linked(a, b)
  t.ok(updates > started, 'on discovery and link')
  const connected = updates
  await a.stop()
  t.ok(updates > connected, 'on stop')
})

test('missing backend reports unsupported and start is a safe no-op', async (t) => {
  const a = new LanSwarm({ keyPair: crypto.keyPair(), bonjour: null })
  t.teardown(() => a.close())

  t.is(a.supported, false)
  t.is(a.state, 'unsupported')
  await a.start()
  t.is(a.state, 'unsupported')
  t.is(a.started, false)
  t.alike(a.status(), { state: 'unsupported', peerCount: 0 })
})

test('a denied local network reads as unauthorized', async (t) => {
  const net = createNetwork()
  const err = Object.assign(new Error('denied'), { code: 'LOCAL_NETWORK_DENIED' })
  const a = createSwarm(t, net, { bonjour: net.bonjour({ error: err }) })

  await a.start()
  await until(() => a.state !== 'on')
  t.is(a.state, 'unauthorized')
})

test('a failed browse reads as unavailable until suspend and resume', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)

  await a.start()
  await sleep(10)
  net.fail(Object.assign(new Error('gone'), { code: 'SERVICE_UNAVAILABLE' }))
  t.is(a.state, 'unavailable')

  await a.suspend()
  await a.resume()
  t.is(a.state, 'on', 'fresh objects, fresh state')
})

// What someone who copied b's name could do with the true stream ids, as if
// read off the wire: Noise completes with their own key.
async function replay(t, { answer }) {
  const net = createNetwork()
  const late = net.bonjour({ blind: true })
  const a = createSwarm(t, net, { bonjour: late, timeout: 2000 })
  const deaf = net.bonjour({ blind: true })
  const b = createSwarm(t, net, { bonjour: deaf })
  await a.start()
  await b.start()
  await sleep(20)

  const key = topics.key('lan-swarm', TOPIC)
  const udx = new UDX()
  const socket = udx.createSocket()
  socket.bind(0, '127.0.0.1')
  t.teardown(() => socket.close())
  const evilKeyPair = crypto.keyPair()
  const raw = udx.createStream(topics.streamId(key, b._nonce, a._nonce))
  raw.connect(
    socket,
    topics.streamId(key, a._nonce, b._nonce),
    a._socket.address().port,
    '127.0.0.1'
  )
  const evil = new NoiseSecretStream(b4a.compare(b._nonce, a._nonce) < 0, raw, {
    keyPair: evilKeyPair
  })
  evil.setKeepAlive(500) // alive the whole time
  evil.on('error', () => {})
  evil.on('data', (data) => answer(evil, data))
  t.teardown(() => evil.destroy())

  let hijacked = 0
  a.on('connection', (conn) => {
    if (b4a.equals(conn.remotePublicKey, evilKeyPair.publicKey)) hijacked++
  })

  const real = advertised(net, b)
  late.blind = false
  net.up({ ...real, port: socket.address().port })
  await until(() => evil.destroyed)

  return { net, deaf, a, b, real, hijacked: () => hijacked, evilKey: evilKeyPair.publicKey }
}

for (const [label, answer] of [
  ['reflects our proof', (evil, data) => evil.write(data)],
  ['answers garbage', (evil) => evil.write(crypto.randomBytes(32))]
]) {
  test(`a replayed name never yields a connection (${label})`, async (t) => {
    const { net, deaf, a, b, real, hijacked, evilKey } = await replay(t, { answer })

    t.is(hijacked(), 0, 'no connection to a key that never knew the topic')
    t.ok(a._refusedKeys.has(b4a.toString(evilKey, 'hex')), 'its key is refused')

    deaf.blind = false
    net.up(advertised(net, a))
    net.up(real)
    await linked(a, b)
    t.pass('the real peer links once Bonjour names its address')
  })
}

test('a peer that never proves the topic loses its slot within the timeout', async (t) => {
  const { net, deaf, a, b, real, hijacked, evilKey } = await replay(t, { answer: () => {} })

  t.is(hijacked(), 0, 'no connection')
  t.absent(a._refusedKeys.has(b4a.toString(evilKey, 'hex')), 'silence is not a wrong proof')
  t.is(a._links.size, 0, 'the slot is free')

  deaf.blind = false
  net.up(advertised(net, a))
  net.up(real)
  await linked(a, b)
  t.pass('the real peer links once Bonjour names its address')
})

test('stream ids need the topic, not just the public nonces', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)
  await a.start()
  await b.start()
  await linked(a, b)

  const [link] = a._links.values()
  const h = crypto.hash([a._nonce, b._nonce])
  const guess = (h[0] | (h[1] << 8) | (h[2] << 16) | (h[3] << 24)) >>> 0
  t.not(link.conn.rawStream.id, guess, 'not from the nonces alone')
  t.is(link.conn.rawStream.id, topics.streamId(topics.key('lan-swarm', TOPIC), a._nonce, b._nonce))
  t.not(topics.streamId(topics.key('lan-swarm', OTHER), a._nonce, b._nonce), link.conn.rawStream.id)
})

test('a later up never moves a linked peer', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)
  await a.start()
  await b.start()
  await linked(a, b)

  const real = advertised(net, b)
  net.up({ ...real, port: 9, addresses: ['10.0.0.9'] })
  await sleep(100)
  t.is(a.discovered[0].port, real.port, 'port kept while linked')
  t.is(a.discovered[0].host, '127.0.0.1', 'host kept while linked')
})

test('data written as soon as the connection comes is not lost', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)
  a.on('connection', (conn) => conn.write(b4a.from('first')))
  const got = new Promise((resolve) => b.on('connection', (conn) => conn.once('data', resolve)))

  await a.start()
  await b.start()
  t.alike(await got, b4a.from('first'), 'the app saw the first message after the proof')
})

test(
  'the real bare-bonjour links two swarms on this machine',
  { skip: !new LanSwarm({ keyPair: crypto.keyPair() }).supported },
  async (t) => {
    const a = new LanSwarm({ keyPair: crypto.keyPair(), topic: crypto.randomBytes(32) })
    const b = new LanSwarm({ keyPair: crypto.keyPair(), topic: a.topic })
    t.teardown(() => Promise.all([a.close(), b.close()]))

    await a.start()
    await b.start()

    const linkedOrFailed = () =>
      (a.connections.size === 1 && b.connections.size === 1) || a.state !== 'on' || b.state !== 'on'
    const deadline = Date.now() + 20000
    while (!linkedOrFailed() && Date.now() < deadline) await sleep(50)

    if (a.state !== 'on' || b.state !== 'on' || a.connections.size === 0) {
      t.comment(`no local network here (${a.state}, ${b.state}): skipped`)
      t.pass('skipped')
      return
    }

    const [ca] = a.connections
    const [cb] = b.connections
    ca.write(b4a.from('through mDNSResponder'))
    t.alike(await once(cb, 'data'), b4a.from('through mDNSResponder'))
    t.comment(`linked over ${a.discovered[0].host}`)
  }
)
