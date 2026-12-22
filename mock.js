const EventEmitter = require('bare-events')

// A shared in-process "local network": every Bonjour made from one
// createNetwork() sees the others' services, the way bare-bonjour does. It
// keeps bare-bonjour's contract: events come after advertise() and browse()
// return and never after destroy(), a browser hears what was advertised
// before it, and a device sees its own advertisement. Services are reached at
// the host the Bonjour was made with, 127.0.0.1 by default.
function createNetwork() {
  const services = new Map()
  const browsers = new Set()
  // The names a browser resolved, in order: what got past its filter.
  const resolved = []

  class Advertiser extends EventEmitter {
    constructor(bonjour, { type, name, port, txt }) {
      super()
      this.type = type
      this.name = name
      this._destroyed = false
      this._service = { name, type, host: bonjour.host, addresses: [bonjour.host], port, txt }

      queueMicrotask(() => {
        if (this._destroyed) return
        if (bonjour.error) return this.emit('error', bonjour.error)
        services.set(name, this._service)
        this.emit('advertise', name)
        for (const browser of browsers) browser._found(this._service)
      })
    }

    destroy() {
      if (this._destroyed) return
      this._destroyed = true
      if (services.get(this.name) !== this._service) return
      services.delete(this.name)
      for (const browser of browsers) browser._lost(this._service)
    }
  }

  class Browser extends EventEmitter {
    constructor(bonjour, { type, filter = null }) {
      super()
      this.type = type
      this.filter = bonjour.filters ? filter : null
      this._bonjour = bonjour
      this._destroyed = false

      queueMicrotask(() => {
        if (this._destroyed) return
        if (bonjour.error) return this.emit('error', bonjour.error)
        browsers.add(this)
        for (const service of services.values()) this._found(service)
      })
    }

    get blind() {
      return this._bonjour.blind
    }

    _resolves(name) {
      if (this.filter !== null && !this.filter(name)) return false
      resolved.push(name)
      return true
    }

    _found(service) {
      if (this.blind || service.type !== this.type || !this._resolves(service.name)) return
      queueMicrotask(() => this._destroyed || this.emit('up', { ...service }))
    }

    _lost(service) {
      if (this.blind || service.type !== this.type) return
      queueMicrotask(
        () => this._destroyed || this.emit('down', { name: service.name, type: this.type })
      )
    }

    destroy() {
      this._destroyed = true
      browsers.delete(this)
    }
  }

  return {
    services,
    browsers,
    resolved,

    // A Bonjour for one device. While `blind` is set its browsers hear no one;
    // `error` fails every advertisement and browse with that error; with
    // `filters: false` it ignores browse's filter, as a bare-bonjour without
    // one would.
    bonjour({ host = '127.0.0.1', blind = false, error = null, filters = true } = {}) {
      const bonjour = {
        host,
        blind,
        error,
        filters,
        advertise: (opts) => new Advertiser(bonjour, opts),
        browse: (opts) => new Browser(bonjour, opts)
      }
      return bonjour
    },

    // Whatever a hostile or broken backend might hand over, unchecked.
    up(service) {
      for (const browser of browsers) {
        if (browser.blind || !browser._resolves(service && service.name)) continue
        queueMicrotask(() => browser._destroyed || browser.emit('up', service))
      }
    },

    down(service) {
      for (const browser of browsers) {
        queueMicrotask(() => browser._destroyed || browser.emit('down', service))
      }
    },

    fail(err) {
      for (const browser of browsers) browser.emit('error', err)
    }
  }
}

module.exports = { createNetwork }
