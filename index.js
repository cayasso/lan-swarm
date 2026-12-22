const NoiseSecretStream = require('@hyperswarm/secret-stream')
const ReadyResource = require('ready-resource')
const safetyCatch = require('safety-catch')
const UDX = require('udx-native')
const b4a = require('b4a')

const service = require('./lib/service')
const knock = require('./lib/knock')
const topics = require('./lib/topic')

const Bonjour = require('#bonjour')

const TAG = 'lan-swarm'
const TAG_PATTERN = /^[A-Za-z0-9-]{1,15}$/
const NO_TOPIC = b4a.alloc(32)
const MAX_PEERS = 16
// bare-bonjour holds at most 64 services per browser
const MAX_FOUND = 64
const MAX_HELD = 256
const TIMEOUT = 10000

// Peers find each other over Bonjour, under names only the same topic
// matches, and link over one UDX stream per pair with Noise on top. A link
// counts once both ends prove the topic. start()/stop() is the user's intent,
// suspend()/resume() the app's lifecycle.
module.exports = class LanSwarm extends ReadyResource {
  constructor(opts = {}) {
    super()

    const {
      keyPair,
      topic = null,
      tag = TAG,
      udx = null,
      shouldConnect = null,
      maxPeers = MAX_PEERS,
      online = false,
      timeout = TIMEOUT
    } = opts

    if (!keyPair) throw new Error('keyPair is required')
    if (shouldConnect !== null && typeof shouldConnect !== 'function') {
      throw new Error('shouldConnect must be a function')
    }
    if (!Number.isSafeInteger(maxPeers) || maxPeers < 0) {
      throw new Error('maxPeers must be a non-negative integer')
    }
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 0x7fffffff) {
      throw new Error('timeout must be a positive 32-bit timer interval')
    }
    if (typeof tag !== 'string' || !TAG_PATTERN.test(tag)) {
      throw new Error('tag must be 1 to 15 letters, digits or hyphens')
    }
    checkTopic(topic)

    this.keyPair = keyPair
    this.tag = tag
    this.shouldConnect = shouldConnect
    this.maxPeers = maxPeers
    this.started = false
    this.suspended = false

    this._bonjour = opts.bonjour !== undefined ? opts.bonjour : createBonjour()
    this._udx = udx
    this._topic = topic && b4a.from(topic)
    this._activeTopic = null
    this._online = online === true
    this._timeout = timeout
    this._key = null
    this._nonce = null
    this._name = null
    this._socket = null
    this._advertiser = null
    this._browser = null
    this._overflow = null
    this._sweep = null
    this._error = null
    /** the advertiser or browsers that failed, for the next sweep to replace */
    this._failed = new Set()
    /** remote public key hex → link */
    this._peers = new Map()
    /** nonce hex → link, open or opening */
    this._links = new Map()
    /** nonce hex → a peer Bonjour found */
    this._found = new Map()
    this._refused = new Set()
    this._refusedKeys = new Set()
    this._knocked = new Set()
    this._turning = null
  }

  get supported() {
    return this._bonjour !== null
  }

  get state() {
    if (!this.supported) return 'unsupported'
    if (this._socket === null) return 'off'
    if (this._error !== null) {
      return this._error.code === 'LOCAL_NETWORK_DENIED' ? 'unauthorized' : 'unavailable'
    }
    return 'on'
  }

  get destroyed() {
    return this.closed
  }

  get topic() {
    return this._topic && b4a.from(this._topic)
  }

  get peers() {
    const peers = new Map()
    for (const [key, link] of this._peers) peers.set(key, link.conn)
    return peers
  }

  get connections() {
    const connections = new Set()
    for (const link of this._peers.values()) connections.add(link.conn)
    return connections
  }

  get connecting() {
    let n = 0
    for (const link of this._links.values()) if (!link.proven) n++
    return n
  }

  get discovered() {
    const list = []
    for (const peer of this._found.values()) {
      const link = this._links.get(peer.id)
      list.push({
        id: peer.id,
        host: peer.host,
        port: peer.port,
        publicKey: peer.publicKey && b4a.from(peer.publicKey),
        linked: !!link && this._peers.get(link.key) === link
      })
    }
    return list
  }

  status() {
    return { state: this.state, peerCount: this._peers.size }
  }

  async start() {
    if (!this.supported || this.closing) return
    this.started = true
    await this._turn()
  }

  async stop() {
    if (this.closing) return this.closing
    this.started = false
    await this._turn(true)
  }

  async suspend() {
    if (this.closing) return this.closing
    this.suspended = true
    await this._turn(true)
  }

  async resume() {
    if (this.closing) return
    this.suspended = false
    await this._turn()
  }

  destroy() {
    return this.close()
  }

  // While online, other paths reach the same devices: the swarm dials only
  // peers that knock, and the ones offline dial it.
  setOnline(online) {
    if (this.closing) return
    online = online === true
    if (online === this._online) return
    this._online = online
    if (online) this._knocked.clear()
    else this._dialFound()
  }

  // A live swarm drops the old topic's links and starts under a fresh nonce.
  async setTopic(topic) {
    if (this.closing) return
    checkTopic(topic)
    const same = topic === this._topic || (topic && this._topic && b4a.equals(topic, this._topic))
    if (!same) this._topic = topic && b4a.from(topic)
    await this._turn()
    if (!same && !this.closing && !this._socket) this.emit('update')
  }

  // not accepting new work: stopped, suspended or closing
  get _halted() {
    return !this.started || this.suspended || this.closing
  }

  // Queued, so a stop or suspend takes effect even after a resume. Intent is
  // read again after _down(), which emits updates.
  _turn(down = false) {
    const last = this._turning ? this._turning.catch(noop) : Promise.resolve()
    this._turning = last.then(async () => {
      if (this._socket && (down || this._activeTopic !== this._topic)) await this._down()
      if (!down && !this._halted && !this._socket) await this._up()
    })
    return this._turning
  }

  async _up() {
    if (this._udx === null) this._udx = new UDX()

    const socket = this._udx.createSocket()
    const key = topics.key(this.tag, this._topic || NO_TOPIC)
    const { nonce, name } = service.create(key)

    try {
      socket.bind(0, '0.0.0.0')
      this._advertiser = this._advertise(name, socket.address().port)
      this._browser = this._browse(name, key)
    } catch (err) {
      if (this._advertiser !== null) this._advertiser.destroy()
      this._advertiser = null
      await socket.close().catch(safetyCatch)
      throw err
    }

    socket.on('message', (data) => socket === this._socket && this._onknock(data))
    socket.on('error', safetyCatch)

    this._key = key
    this._activeTopic = this._topic
    this._nonce = nonce
    this._name = name
    this._socket = socket
    this._error = null

    // Knock failed peers still advertised, or two that failed each other at
    // once would wait for ever.
    this._sweep = setInterval(() => {
      this._recover()
      this._knockFailed()
    }, this._timeout)
    this._sweep.unref()
    this.emit('update')
  }

  _advertise(name, port) {
    const advertiser = this._bonjour.advertise({
      type: this.tag,
      name,
      port,
      txt: {},
      unique: true
    })
    const current = () => advertiser === this._advertiser
    advertiser.on('advertise', (actual) => {
      if (current() && actual !== name) {
        this._onerror(new Error('Bonjour renamed the service'), advertiser)
      }
    })
    advertiser.on('error', (err) => current() && this._onerror(err, advertiser))
    return advertiser
  }

  _browse(name, key, skip = null) {
    const filter = (found) =>
      found !== name && !skip?.has(found.slice(0, service.NONCE * 2)) && service.matches(found, key)
    const browser = this._bonjour.browse({ type: this.tag, filter })
    const current = () => browser === this._browser || browser === this._overflow
    browser.on('up', (found) => current() && this._onup(found))
    browser.on('down', (found) => current() && this._ondown(found))
    browser.on('error', (err) => current() && this._onerror(err, browser))
    return browser
  }

  // Bonjour holds service 65 until one of the first 64 disappears. A dial
  // timing out doesn't remove a service, so browse the remaining names once.
  _browseOverflow() {
    if (this._overflow || this._found.size < MAX_FOUND || this._socket === null) return
    try {
      this._overflow = this._browse(this._name, this._key, new Set(this._found.keys()))
    } catch (err) {
      this._onerror(err, this._browser)
    }
  }

  // The system's mDNS service can fail or restart at any time, and what failed
  // never works again. The links need neither, so they stay up. The state
  // changes once a whole sweep passes without a failure.
  _recover() {
    if (this._error === null) return
    if (this._failed.size === 0) {
      this._error = null
      this.emit('update')
      return
    }

    const advertiser = this._failed.has(this._advertiser)
    const browser = this._failed.has(this._browser) || this._failed.has(this._overflow)
    this._failed.clear()

    if (advertiser) this._readvertise()
    if (browser) this._rebrowse()
  }

  _readvertise() {
    this._advertiser.destroy()
    try {
      this._advertiser = this._advertise(this._name, this._socket.address().port)
    } catch (err) {
      this._onerror(err, this._advertiser)
    }
  }

  // The new browser reports every service again, and none that left meanwhile.
  _rebrowse() {
    this._browser.destroy()
    if (this._overflow) this._overflow.destroy()
    this._overflow = null
    this._found.clear()
    try {
      this._browser = this._browse(this._name, this._key)
    } catch (err) {
      this._onerror(err, this._browser)
    }
    this.emit('update')
  }

  async _down() {
    const socket = this._socket

    this._advertiser.destroy()
    this._browser.destroy()
    if (this._overflow) this._overflow.destroy()
    this._overflow = null
    clearInterval(this._sweep)
    this._sweep = null
    this._advertiser = this._browser = this._socket = this._nonce = this._name = this._key = null

    this._activeTopic = null
    for (const link of this._links.values()) {
      clearTimeout(link.wait)
      if (link.raw !== null) link.raw.destroy()
      link.conn.destroy()
    }
    this._links.clear()
    this._peers.clear()
    this._found.clear()
    this._refused.clear()
    this._refusedKeys.clear()
    this._knocked.clear()
    this._failed.clear()

    await socket.close().catch(safetyCatch)
    this.emit('update')
  }

  _onerror(err, source) {
    this._failed.add(source)
    if (this._error?.code === 'LOCAL_NETWORK_DENIED') return
    this._error = err
    this.emit('update')
  }

  _onup(found) {
    const record = service.parse(found, this._key)
    if (!record || b4a.equals(record.nonce, this._nonce)) return

    const { id, host, port, alternate } = record
    const known = this._found.get(id)
    if (!known && this._found.size >= MAX_FOUND && !this._evict()) return

    const link = this._links.get(id)
    if (link) {
      // Keep the proven identity and endpoint across a Bonjour down/up.
      // A changed address is only a candidate for the next dial.
      link.pending = host === link.peer.host && port === link.peer.port ? null : record
      if (known) return
      this._found.set(id, link.peer)
      this.emit('update')
      return
    }

    const peer = known || { ...record, publicKey: null, failed: false, retried: false, cleared: 0 }
    const changed = !known || peer.host !== host || peer.port !== port
    peer.host = host
    peer.port = port
    peer.alternate = alternate
    peer.failed = false
    if (!known) this._found.set(id, peer)
    if (changed) this.emit('update')
    this._consider(peer)
  }

  // The links stay up: a link outlives its advertisement, and its keepalive
  // tells when the peer is really gone.
  _ondown(found) {
    const name = found && found.name
    if (!service.matches(name, this._key)) return

    const id = name.slice(0, service.NONCE * 2)
    this._knocked.delete(id)
    if (this._found.delete(id)) this.emit('update')
  }

  _onknock(data) {
    const nonce = knock.decode(data, this._key, this._nonce)
    if (nonce === null || b4a.equals(nonce, this._nonce)) return

    const id = b4a.toString(nonce, 'hex')
    const link = this._links.get(id)
    if (link?.proven) {
      // A peer with a shorter timeout may need a keepalive before our next.
      const now = Date.now()
      if (!link.conn.destroying && now - link.lastReply >= Math.min(100, this._timeout / 2)) {
        link.lastReply = now
        link.conn.sendKeepAlive()
      }
      return
    }
    if (link?.opened) return
    hold(this._knocked, id)
    if (link) {
      link.knocked = true
      if (link.raw !== null) this._startHandshake(link)
      return
    }

    // Dialled once Bonjour gives its address, if it hasn't yet.
    const peer = this._found.get(id)
    if (peer === undefined) return

    // A knock clears a failed peer at most once per timeout.
    if (peer.failed) {
      const now = Date.now()
      if (now - peer.cleared < this._timeout) return
      peer.cleared = now
      peer.failed = false
    }
    this._consider(peer)
  }

  // Full of peers that never answered, the oldest makes room: otherwise a
  // crowd of dead advertisements would keep a real peer out.
  _evict() {
    for (const [id, peer] of this._found) {
      if (!peer.failed || this._links.has(id)) continue
      this._found.delete(id)
      return true
    }
    return false
  }

  _dialFound() {
    for (const peer of this._found.values()) {
      if (this._links.size >= this.maxPeers) break
      this._consider(peer)
    }
  }

  _consider(peer) {
    if (this._socket === null || peer.failed || this._halted) return
    if (this._links.has(peer.id) || this._refused.has(peer.id)) return
    if (this._online && !this._knocked.has(peer.id)) return
    if (this._links.size >= this.maxPeers) return

    this._dial(peer)
  }

  _dial(peer) {
    let raw = null

    try {
      raw = this._udx.createStream(topics.streamId(this._key, this._nonce, peer.nonce))
      raw.on('error', safetyCatch)
      raw.connect(
        this._socket,
        topics.streamId(this._key, peer.nonce, this._nonce),
        peer.port,
        peer.host
      )
    } catch (err) {
      if (raw !== null) raw.destroy()
      safetyCatch(err)
      if (useAlternate(peer)) return this._dial(peer)
      peer.failed = true
      this._browseOverflow()
      return
    }

    const isInitiator = b4a.compare(this._nonce, peer.nonce) < 0
    // If we initiate before the peer opens its stream, UDX drops Noise msg 1
    // and stalls for a 1s+ RTO. Wait briefly for its knock before sending.
    const defer = isInitiator && !this._knocked.has(peer.id)
    const conn = new NoiseSecretStream(isInitiator, raw, {
      keyPair: this.keyPair,
      autoStart: false
    })
    const link = {
      conn,
      raw,
      peer,
      key: null,
      pending: null,
      lastReply: 0,
      opened: false,
      proven: false,
      rejected: false,
      knocked: false,
      at: Date.now(),
      wait: null
    }

    conn.on('error', safetyCatch)
    conn.on('open', () => this._onopen(link))
    conn.on('close', () => {
      if (link.raw !== null) link.raw.destroy()
      this._onclose(link)
    })

    this._links.set(peer.id, link)
    if (!defer) this._startHandshake(link)
    this._sendKnock(peer)
    // One lost datagram must not strand a peer: knock again, then start anyway.
    link.wait = setTimeout(
      () => {
        if (link.opened || !this._live(link)) return
        this._sendKnock(peer)
        if (link.raw !== null) {
          link.wait = setTimeout(() => this._startHandshake(link), Math.min(50, this._timeout / 6))
        }
      },
      Math.min(200, this._timeout / 3)
    )
    this.emit('update')
  }

  _live(link) {
    return this._links.get(link.peer.id) === link && !link.conn.destroying
  }

  _startHandshake(link) {
    if (link.raw === null || !this._live(link)) return
    const raw = link.raw
    link.raw = null
    // The timeout covers the opening too: a forged name may lead nowhere.
    link.conn.start(raw, { keyPair: this.keyPair })
    link.conn.setTimeout(Math.max(1, this._timeout - (Date.now() - link.at)))
    link.conn.setKeepAlive(this._timeout / 2)
  }

  // A datagram, never a dial: a peer that never answers costs nothing more.
  _knockFailed() {
    if (this._online) return
    for (const peer of this._found.values()) {
      if (peer.failed && !this._links.has(peer.id)) this._sendKnock(peer)
    }
  }

  _sendKnock(peer) {
    const data = peer.knock || (peer.knock = knock.encode(this._key, this._nonce, peer.nonce))
    this._socket.send(data, peer.port, peer.host).catch(safetyCatch)
  }

  // Noise proved the key; now each end proves it knows the topic, as its first
  // message. A name anyone can copy earns a dial, never a connection.
  _onopen(link) {
    const { conn } = link
    if (!this._live(link)) return

    clearTimeout(link.wait)
    this._knocked.delete(link.peer.id)
    link.opened = true
    link.at = Date.now()
    link.peer.publicKey = b4a.from(conn.remotePublicKey)
    link.key = b4a.toString(conn.remotePublicKey, 'hex')

    if (this._refusedKeys.has(link.key)) return this._reject(link)

    conn.write(topics.proof(this._key, conn.handshakeHash, conn.isInitiator))
    conn.once('data', (data) => this._onproof(link, data))

    // Keepalives cannot extend the deadline for proof or an admission decision.
    link.wait = setTimeout(() => this._reject(link), this._timeout)
  }

  _onproof(link, data) {
    const { conn } = link

    // Held until the app listens: what follows the proof is the app's.
    conn.pause()

    if (!this._live(link)) return
    if (!b4a.equals(data, topics.proof(this._key, conn.handshakeHash, !conn.isInitiator))) {
      hold(this._refusedKeys, link.key)
      return this._reject(link)
    }

    if (b4a.equals(conn.remotePublicKey, this.keyPair.publicKey)) return this._track(link, false)
    if (!this.shouldConnect) return this._track(link, true)
    this._authorize(link).catch(safetyCatch)
  }

  async _authorize(link) {
    let allowed
    try {
      allowed = await this.shouldConnect(b4a.from(link.peer.publicKey))
    } catch {
      allowed = false
    }
    this._track(link, allowed)
  }

  // Not the peer the name promised: no redial until Bonjour reports it again.
  _reject(link) {
    link.rejected = true
    link.conn.destroy()
  }

  _onclose(link) {
    const { peer } = link

    clearTimeout(link.wait)
    if (this._links.get(peer.id) !== link) return
    this._links.delete(peer.id)

    if (this._peers.get(link.key) === link) {
      this._peers.delete(link.key)
      this._unretire(peer, peer.publicKey)
    }

    if (this._socket !== null && !this._refused.has(peer.id)) {
      // A link that outlived its timeout earns a new retry; one refused right
      // after the handshake does not, or it would be redialled for ever.
      if (link.opened && Date.now() - link.at >= this._timeout) peer.retried = false

      // A dial that never opened waits for the peer to be heard again or
      // knock, unless it knocked already; a link that dropped is redialled once.
      if (link.rejected) peer.failed = true
      else if (link.pending) {
        Object.assign(peer, link.pending)
        peer.retried = false
      } else if (!link.opened) peer.failed = !useAlternate(peer) && !link.knocked
      else if (peer.retried) peer.failed = true
      else peer.retried = true
      if (peer.failed) this._browseOverflow()
    }

    this.emit('update')
    this._dialFound()
  }

  _track(link, allowed) {
    const { conn, key, peer } = link
    clearTimeout(link.wait)
    if (!this._live(link)) return
    if (this._halted || this._topic !== this._activeTopic) return conn.destroy()
    const existing = this._peers.get(key)

    // Both ends must keep the same link.
    if (!allowed || (existing && preferred(existing.conn) && !preferred(conn))) {
      hold(this._refused, peer.id)
      return conn.destroy()
    }

    link.proven = true
    this._peers.set(key, link)

    // A peer quiet past 3/4 of the timeout gets one knock, which doesn't
    // extend the stream's own deadline.
    link.wait = setTimeout(() => this._live(link) && this._sendKnock(peer), this._timeout * 0.75)
    link.wait.unref()
    const refresh = () => link.wait.refresh()
    conn.rawStream.on('data', refresh)
    conn.once('close', () => conn.rawStream.off('data', refresh))

    if (existing !== undefined) {
      hold(this._refused, existing.peer.id)
      existing.conn.destroy()
    }

    this.emit('connection', link.conn)
    this.emit('update')
  }

  // A duplicate retired for a link that is now gone may stand in for it, as
  // when a peer restarted while its old link lingered.
  _unretire(gone, publicKey) {
    for (const peer of this._found.values()) {
      if (peer === gone || peer.publicKey === null) continue
      if (!b4a.equals(peer.publicKey, publicKey) || !this._refused.delete(peer.id)) continue
      peer.failed = false
      peer.retried = false
    }
  }

  async _close() {
    this.started = false
    await this._turn(true)
  }
}

// Some OS versions reject the native addon: that reads as unsupported.
function createBonjour() {
  if (Bonjour === null) return null

  try {
    return new Bonjour()
  } catch (err) {
    console.error('[lan-swarm] failed to load:', err)
    return null
  }
}

function useAlternate(peer) {
  if (!peer.alternate) return false
  peer.host = peer.alternate
  peer.alternate = null
  return true
}

function checkTopic(topic) {
  if (topic === null) return
  if (!b4a.isBuffer(topic) || topic.byteLength !== 32) {
    throw new Error('topic must be a 32-byte buffer')
  }
}

// Full, the oldest entry makes room.
function hold(set, value) {
  if (set.has(value)) return
  if (set.size >= MAX_HELD) set.delete(set.values().next().value)
  set.add(value)
}

// the link whose initiator holds the smaller key; two links made the same way
// keep the newer
function preferred(conn) {
  return conn.isInitiator === b4a.compare(conn.publicKey, conn.remotePublicKey) < 0
}

function noop() {}
