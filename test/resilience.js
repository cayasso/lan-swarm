const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const UDX = require('udx-native')
const Bonjour = require('bare-bonjour')
const EventEmitter = require('bare-events')

const LanSwarm = require('..')
const service = require('../lib/service')
const topics = require('../lib/topic')
const {
  TOPIC,
  OTHER,
  createNetwork,
  createSwarm,
  sleep,
  until,
  link,
  linked,
  advertised
} = require('./helpers')

test('validate connection limits, timers and admission callback', (t) => {
  const keyPair = crypto.keyPair()
  for (const timeout of [0, -1, NaN, Infinity, '100', 2 ** 31]) {
    t.exception(() => new LanSwarm({ keyPair, timeout, bonjour: null }), /timeout/)
  }
  for (const maxPeers of [-1, 1.5, NaN, Infinity, '1']) {
    t.exception(() => new LanSwarm({ keyPair, maxPeers, bonjour: null }), /maxPeers/)
  }
  t.exception(() => new LanSwarm({ keyPair, shouldConnect: true, bonjour: null }), /shouldConnect/)
})

for (const method of ['start', 'resume', 'setTopic']) {
  test(method + ' retries after a synchronous setup failure', async (t) => {
    const net = createNetwork()
    const bonjour = net.bonjour()
    const a = createSwarm(t, net, { bonjour })
    if (method !== 'start') await a.start()
    if (method === 'resume') await a.suspend()

    const browse = bonjour.browse
    bonjour.browse = () => {
      throw new Error('temporarily unavailable')
    }
    const attempt = () => (method === 'setTopic' ? a.setTopic(OTHER) : a[method]())
    await t.exception(attempt(), /temporarily unavailable/)
    t.is(a.state, 'off')
    t.is(net.services.size, 0)
    bonjour.browse = browse
    await attempt()
    t.is(a.state, 'on')
    t.is(net.browsers.size, 1)
  })
}

test('overlapping lifecycle calls wait for teardown and refresh the backend', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  await a.start()
  const before = advertised(net, a).name
  net.fail(new Error('gone'))
  await Promise.all([a.suspend(), a.resume()])
  t.is(a.state, 'on')
  t.not(advertised(net, a).name, before)

  const stopping = a.stop()
  await a.stop()
  t.is(a.state, 'off')
  t.is(net.services.size, 0)
  await stopping
  await a.start()
  net.fail(new Error('gone'))
  await Promise.all([a.stop(), a.start()])
  t.is(a.state, 'on')
})

test('stopping during a topic change does not bring the socket back', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  await a.start()
  let stopping = null
  const states = []
  a.on('update', () => {
    states.push(a.state)
    if (!stopping && a.state === 'off') stopping = a.stop()
  })
  await a.setTopic(OTHER)
  await stopping
  t.absent(states.includes('on'))
  t.is(a.state, 'off')
})

test('teardown publishes a consistent snapshot and destroy is final', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)
  const c = createSwarm(t, net)
  await Promise.all([a.start(), b.start(), c.start()])
  await until(() => a.connections.size === 2)
  const states = []
  a.on('update', () => states.push(a.status()))
  await a.destroy()
  t.alike(states, [{ state: 'off', peerCount: 0 }])
  await a.setTopic(OTHER)
  await a.suspend()
  t.alike(a.topic, TOPIC)
  t.absent(a.suspended)
  t.is(states.length, 1)
})

test('local network denial takes priority until restart', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  await a.start()
  const denied = Object.assign(new Error('denied'), { code: 'LOCAL_NETWORK_DENIED' })
  a._advertiser.emit('error', denied)
  net.fail(new Error('gone'))
  t.is(a.state, 'unauthorized')
  await a.suspend()
  await a.resume()
  t.is(a.state, 'on')
})

for (const part of ['browser', 'advertiser']) {
  test('a failed ' + part + ' is replaced without dropping links', async (t) => {
    const net = createNetwork()
    const a = createSwarm(t, net, { timeout: 300 })
    const b = createSwarm(t, net)
    await Promise.all([a.start(), b.start()])
    const [conn] = await linked(a, b)
    const { name, port } = advertised(net, a)
    const failed = a['_' + part]
    const states = []
    a.on('update', () => states.push(a.state))

    failed.emit('error', new Error('gone'))
    failed.destroy()
    t.is(a.state, 'unavailable')

    await until(() => a.state === 'on')
    t.not(a['_' + part], failed)
    t.absent(conn.destroyed)
    t.alike([advertised(net, a).name, advertised(net, a).port], [name, port])
    t.is(states.lastIndexOf('unavailable') + 1, states.indexOf('on'), 'one change of state')

    const c = createSwarm(t, net)
    await c.start()
    await until(() => a.connections.size === 2 && c.connections.size === 2)
  })
}

test('Bonjour is retried until it works, reading as unavailable meanwhile', async (t) => {
  const net = createNetwork()
  const bonjour = net.bonjour({ error: new Error('gone') })
  const a = createSwarm(t, net, { bonjour, timeout: 100 })
  await a.start()
  await until(() => a.state === 'unavailable')

  const states = []
  a.on('update', () => states.push(a.state))
  const browse = bonjour.browse
  let tries = 0
  bonjour.browse = (opts) => {
    if (++tries === 2) throw new Error('temporarily unavailable')
    return browse(opts)
  }
  await until(() => tries === 4)
  t.absent(states.includes('on'), 'no flapping')

  bonjour.error = null
  await until(() => a.state === 'on')
  t.is(net.browsers.size, 1)
  t.is(net.services.size, 1)

  net.fail(new Error('gone'))
  await a.stop()
  const stopped = tries
  await sleep(250)
  t.is(tries, stopped, 'no retry once stopped')
  t.is(net.browsers.size, 0)
})

test('a peer that left while the browser was down is forgotten', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { timeout: 200 })
  const b = createSwarm(t, net)
  await Promise.all([a.start(), b.start()])
  await linked(a, b)

  a._browser.emit('error', new Error('gone'))
  a._browser.destroy()
  await b.stop()
  await until(() => a.state === 'on')
  t.is(a.discovered.length, 0)
})

test('topic and discovery snapshots do not share mutable identity buffers', async (t) => {
  const net = createNetwork()
  const topic = b4a.from(TOPIC)
  const a = createSwarm(t, net, { topic })
  const b = createSwarm(t, net)
  await a.start()
  await b.start()
  const [conn] = await linked(a, b)
  const name = advertised(net, a).name
  a.discovered[0].publicKey.fill(0)
  t.alike(conn.remotePublicKey, b.keyPair.publicKey)
  a.topic.fill(0)
  t.alike(a.topic, TOPIC)
  topic.set(OTHER)
  await a.setTopic(topic)
  t.not(advertised(net, a).name, name)
  t.is(a.connections.size, 0)
  topic.fill(0)
  t.alike(a.topic, OTHER)
})

test('admission waits for an asynchronous decision and drops a refusal', async (t) => {
  const net = createNetwork()
  let decide
  const a = createSwarm(t, net, {
    shouldConnect: () => new Promise((resolve) => (decide = resolve))
  })
  const b = createSwarm(t, net)
  let events = 0
  a.on('connection', () => events++)
  await a.start()
  await b.start()
  await until(() => !!decide)
  t.is(a.connecting, 1)
  t.is(a.connections.size, 0)
  decide(false)
  await until(() => a.connecting === 0)
  t.is(events, 0)
  t.is(a.connections.size, 0)
})

test('rediscovery keeps a live peer and ignores identical updates', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net)
  const b = createSwarm(t, net)
  await a.start()
  await b.start()
  const [conn] = await linked(a, b)
  const record = advertised(net, b)
  let updates = 0
  a.on('update', () => updates++)
  net.up(record)
  await sleep(10)
  t.is(updates, 0)
  net.down(record)
  await until(() => a.discovered.length === 0)
  net.up({ ...record, port: record.port === 9999 ? 9998 : 9999 })
  await until(() => a.discovered.length === 1)
  t.is(link(a), conn)
  t.ok(a.discovered[0].linked)
  t.alike(a.discovered[0].publicKey, b.keyPair.publicKey)
  t.is(a.discovered[0].port, record.port)
})

for (const initiator of [true, false]) {
  test('one lost knock is retried, dialler initiates: ' + initiator, async (t) => {
    const net = createNetwork()
    const x = createSwarm(t, net, { online: true, timeout: 2000 })
    const y = createSwarm(t, net, { online: true, timeout: 2000 })
    await x.start()
    await y.start()
    await until(() => x.discovered.length === 1 && y.discovered.length === 1)

    const xInitiates = b4a.compare(x._nonce, y._nonce) < 0
    const [a, b] = xInitiates === initiator ? [y, x] : [x, y]
    let knocks = 0
    const send = b._socket.send.bind(b._socket)
    b._socket.send = (...args) => (++knocks === 1 ? Promise.resolve(true) : send(...args))
    b.setOnline(false)
    await linked(a, b)
    t.is(knocks, 2)

    b.setOnline(true)
    link(a).destroy()
    await until(() => !a.connections.size && !b.connections.size)
    await sleep(100)
    t.is(a.connections.size + b.connections.size + a.connecting + b.connecting, 0)
  })
}

test('the initial knock leaves one recovery attempt after two quick drops', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { timeout: 2000 })
  const b = createSwarm(t, net, { timeout: 2000 })
  await a.start()
  await b.start()
  const [first] = await linked(a, b)
  first.destroy()
  await until(() => link(a) && link(a) !== first)
  const [second] = await linked(a, b)
  second.destroy()
  await until(() => a._links.size + b._links.size === 0)
  net.up(advertised(net, a))
  await sleep(300)
  t.is(a.connections.size, 1)
  t.is(b.connections.size, 1)
})

test(
  'peers that gave up on each other relink without rediscovery',
  { timeout: 10000 },
  async (t) => {
    const net = createNetwork()
    const a = createSwarm(t, net, { timeout: 500 })
    const b = createSwarm(t, net, { timeout: 500 })
    await a.start()
    await b.start()
    const [first] = await linked(a, b)
    first.destroy()
    await until(() => link(a) && link(a) !== first)
    const [second] = await linked(a, b)
    second.destroy()
    await until(() => a._links.size + b._links.size === 0)
    await linked(a, b)
    t.pass('relinked while both stayed advertised')
  }
)

test('a corrected address is tried after the first attempt times out', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { online: true, timeout: 300 })
  const b = createSwarm(t, net, { online: true, timeout: 300 })
  const idle = new UDX().createSocket()
  idle.bind(0, '127.0.0.1')
  t.teardown(() => idle.close())
  await a.start()
  await b.start()
  const record = advertised(net, b)
  net.up({ ...record, port: idle.address().port })
  await until(() => a.discovered[0]?.port === idle.address().port)
  a.setOnline(false)
  t.is(a.connecting, 1)
  net.up(record)
  await sleep(600)
  t.is(a.discovered[0].port, record.port)
  t.is(a.connections.size, 1)
})

test('idle peers tolerate different local timeouts', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, { timeout: 300 })
  const b = createSwarm(t, net, { timeout: 1200 })
  await a.start()
  await b.start()
  const [first] = await linked(a, b)
  await sleep(1000)
  t.ok(link(a) === first && !first.destroying)
})

test('only dial usable IPv4 addresses', (t) => {
  const key = topics.key('lan-swarm', TOPIC)
  const { name } = service.create(key)
  const found = { name, addresses: ['999.1.1.1'], port: 1234 }
  t.is(service.parse(found, key), null)
  found.addresses.push('127.0.0.1')
  t.is(service.parse(found, key).host, '127.0.0.1')
})

test('synchronous dial errors are retried only after new information', async (t) => {
  const net = createNetwork()
  const udx = new UDX()
  let attempts = 0
  udx.createStream = () => {
    attempts++
    throw new Error('no route')
  }
  const a = createSwarm(t, net, { udx })
  const b = createSwarm(t, net, { online: true })
  await a.start()
  await b.start()
  await until(() => attempts === 1)
  a.setOnline(true)
  a.setOnline(false)
  t.is(attempts, 1)
  net.up(advertised(net, b))
  await sleep(20)
  t.is(attempts, 2)
})

test('a full Bonjour browser still admits a newcomer after failed dials', async (t) => {
  const net = createNetwork()
  const records = []
  const browsers = new Set()
  const key = topics.key('lan-swarm', TOPIC)

  // Use the pinned browser's real filtering and waiting list, with no native network.
  class Advertiser extends EventEmitter {
    destroy() {}
  }
  class Browser extends EventEmitter {
    constructor({ filter }) {
      super()
      this.filter = filter
      browsers.add(this)
      queueMicrotask(() => {
        for (const entry of records) this.found(entry)
      })
    }
    found(entry) {
      if (browsers.has(this) && this.filter(entry.name)) this.emit('up', entry)
    }
    destroy() {
      browsers.delete(this)
    }
  }

  const bonjour = new Bonjour({ platform: { Advertiser, Browser } })
  const udx = new UDX()
  udx.createStream = () => {
    throw new Error('no route')
  }
  const a = createSwarm(t, net, { bonjour, udx })
  function record(port) {
    const { name } = service.create(key)
    return { name, type: '_lan-swarm._udp', port, addresses: ['192.168.1.2'], txt: {} }
  }
  for (let i = 1; i <= 64; i++) records.push(record(i))
  await a.start()
  await until(() => a.discovered.length === 64)
  const next = record(65)
  records.push(next)
  for (const browser of browsers) browser.found(next)
  await sleep(20)
  t.is(a.discovered.length, 64)
  t.ok(a.discovered.some((peer) => peer.port === 65))
  t.absent(a.discovered.some((peer) => peer.port === 1))
  await a.stop()
  t.is(browsers.size, 0)
})

for (const mode of ['throw', 'reject', 'timeout', 'stop']) {
  test('admission never exposes a connection after ' + mode, async (t) => {
    const net = createNetwork()
    let called = false
    let decide
    const a = createSwarm(t, net, {
      timeout: 400,
      shouldConnect() {
        called = true
        if (mode === 'throw') throw new Error('policy unavailable')
        if (mode === 'reject') return Promise.reject(new Error('policy unavailable'))
        return new Promise((resolve) => (decide = resolve))
      }
    })
    const b = createSwarm(t, net, { timeout: 400 })
    let events = 0
    a.on('connection', () => events++)
    await a.start()
    await b.start()
    await until(() => called)
    if (mode === 'stop') await a.stop()
    await until(() => a._links.size === 0)
    if (decide) decide(true)
    await sleep(30)
    t.is(events, 0)
    t.is(a.connections.size, 0)
  })
}

test('async admission preserves the first message and isolates the key', async (t) => {
  const net = createNetwork()
  const a = createSwarm(t, net, {
    async shouldConnect(key) {
      key.fill(0)
      await sleep(30)
      return true
    }
  })
  const b = createSwarm(t, net)
  const message = new Promise((resolve) => a.on('connection', (conn) => conn.once('data', resolve)))
  b.on('connection', (conn) => conn.write(b4a.from('first')))
  await a.start()
  await b.start()
  t.alike(await message, b4a.from('first'))
  t.alike(a.discovered[0].publicKey, b.keyPair.publicKey)
  t.alike(link(a).remotePublicKey, b.keyPair.publicKey)
})

test('one alternative address is tried after an unusable first route', async (t) => {
  const net = createNetwork()
  const udx = new UDX()
  const create = udx.createStream.bind(udx)
  const hosts = []
  udx.createStream = (id) => {
    const stream = create(id)
    const connect = stream.connect.bind(stream)
    stream.connect = (socket, remote, port, host) => {
      hosts.push(host)
      if (host !== '127.0.0.1') throw new Error('no route')
      connect(socket, remote, port, host)
    }
    return stream
  }
  const a = createSwarm(t, net, { udx, online: true })
  const b = createSwarm(t, net, { online: true })
  await a.start()
  await b.start()
  net.up({ ...advertised(net, b), addresses: ['192.168.1.1', '127.0.0.1'] })
  await until(() => a.discovered[0]?.host === '192.168.1.1')
  a.setOnline(false)
  await linked(a, b)
  t.alike(hosts, ['192.168.1.1', '127.0.0.1'])
  t.is(a.discovered[0].host, '127.0.0.1')
})
