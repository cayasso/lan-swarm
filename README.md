# lan-swarm

> [!IMPORTANT]
> This module is experimental. The API is subject to change and may break at any time.

Local network transport shaped like [hyperswarm](https://github.com/holepunchto/hyperswarm) and [ble-swarm](https://github.com/holepunchto/ble-swarm). Devices on the same network find each other with Bonjour, through [bare-bonjour](https://github.com/cayasso/bare-bonjour), and link over [UDX](https://github.com/holepunchto/udx-native) with Noise on top. No DHT and no internet needed. The connections are the same `NoiseSecretStream`s hyperswarm emits, so a link feeds straight into corestore replication.

Only devices that know the topic link with each other, and the topic itself never goes on the network.

See the [spec](SPEC.md) for the full design.

## Installation

```
npm i github:cayasso/lan-swarm
```

Runs under Bare on iOS, macOS, Android, Linux and Windows. Elsewhere the module loads fine and reports `unsupported`.

## Usage

```js
const LanSwarm = require('lan-swarm')

const lan = new LanSwarm({ keyPair, topic })

lan.on('connection', (conn) => {
  // conn is a NoiseSecretStream: handshake done, duplicate links already deduped
  store.replicate(conn)
})

await lan.start() // advertise and browse

await lan.setTopic(otherTopic) // retune live, links to the old topic drop

await lan.suspend() // app backgrounds: socket and Bonjour down, start intent kept
await lan.resume() // app foregrounds: up again
```

## API

#### `const lan = new LanSwarm(opts = {})`

Construct a new swarm. `opts` can include:

- `keyPair`: the static Noise keypair used for identity and encryption, e.g. the hyperswarm keypair. Required.
- `topic`: the 32-byte topic. Defaults to `null`, a public group for everyone using the same tag.
- `tag`: the app's name on the network, 1 to 15 letters, digits or hyphens. The Bonjour type is `_<tag>._udp`. Defaults to `'lan-swarm'`.
- `udx`: the UDX instance to use, e.g. `dht.udx`. Defaults to a new one.
- `shouldConnect(remotePublicKey)`: return `false`, or a promise for it, to refuse a peer.
- `maxPeers`: links open or opening at once. Defaults to `16`.
- `online`: while `true` an internet path is up, so the swarm waits for offline peers to reach out instead of dialling everyone. Defaults to `false`.
- `timeout`: how long a link may stay silent, in milliseconds. Defaults to `10000`.

#### `lan.connecting`

Number of links still opening.

#### `lan.connections`

A Set of the live `NoiseSecretStream`s.

#### `lan.peers`

A Map of the live links, keyed by remote public key hex string.

#### `lan.discovered`

An array of the devices on the topic that Bonjour reported, linked or not: `{ id, host, port, publicKey, linked }`.

- `id`: the id the device advertised under, new at each of its starts.
- `host`, `port`: where it takes links.
- `publicKey`: the key the device proved, otherwise `null`.
- `linked`: `true` while our link to it is up.

#### `lan.state`

One of `unsupported | off | unauthorized | unavailable | on`. `unauthorized` means the app may not use the local network, `unavailable` that Bonjour failed. Either way the swarm keeps its links and tries again every `timeout`; `suspend()` and `resume()` try at once.

#### `lan.supported`

`true` when a Bonjour backend is present, `false` elsewhere.

#### `lan.started`, `lan.suspended`

The two intents, as flags.

#### `lan.destroyed`

`true` once the swarm has been closed (hyperswarm parity for `closed`).

#### `lan.on('connection', (conn) => {})`

Emitted per deduped, opened link. `conn` is a Noise-encrypted Duplex stream.

#### `lan.on('update', () => {})`

Emitted on any state, link or `discovered` change. Useful for user interfaces.

#### `await lan.start()`

Advertise and browse. This is the durable "enabled" intent.

#### `await lan.stop()`

Stop advertising and browsing, and drop every link.

#### `await lan.suspend()`

Take the socket and Bonjour down while the app is in the background, keeping the start/stop intent so `resume()` restores exactly that.

#### `await lan.resume()`

Come back up after `suspend()`.

#### `lan.topic`

The current 32-byte topic, or `null` when none was given.

#### `await lan.setTopic(topic)`

Switch the single active topic, live. Links to the old topic drop. `topic` must be a 32-byte buffer or `null`.

#### `lan.setOnline(online)`

Tell the swarm whether an internet path is up, see `online`.

#### `lan.status()`

A `{ state, peerCount }` snapshot, handy for reporting up to the host.

#### `await lan.destroy()`

Tear down for good, alias for `close()`. The instance is single-use afterwards.

## Platforms

- **iOS and macOS:** list `_<tag>._udp` in `NSBonjourServices` and say why in `NSLocalNetworkUsageDescription`. The first use shows the local network prompt.

  ```xml
  <key>NSBonjourServices</key>
  <array>
    <string>_lan-swarm._udp</string>
  </array>
  <key>NSLocalNetworkUsageDescription</key>
  <string>Finds your other devices on this network.</string>
  ```

- **Android:** the permissions `INTERNET`, `ACCESS_NETWORK_STATE` and `CHANGE_WIFI_MULTICAST_STATE`, and `ACCESS_LOCAL_NETWORK` when targeting API 37 or later.
- **Linux:** `avahi-daemon` running.
- **Windows:** Windows 10 version 1809 or later.

## Design notes

- Everything secret comes from one key derived from the tag and the topic. It is never sent.
- Each start advertises under a fresh name that only devices with the topic can make. Other names are ignored before the system even resolves them.
- A link counts only once Noise proves the peer's key and both sides prove they know the topic. `shouldConnect` sees that proven key.
- Only the private and link-local addresses Bonjour reports are dialled.
- A small signed datagram, a knock, asks a peer to dial back, so two devices meet even when only one has heard the other yet.
- Peers heard, links and refusals are all bounded, so a crowded or hostile network can't exhaust a device.
- IPv4 only for now.

## Spam and DoS protection

Someone on the network may try to overwhelm a device with junk. Each row is an attack, what stops it, and the test that proves it. The last two rows are what it can't stop.

| Attack                                              | Protection                                                                                                             | Test                                                                                |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Flood of fake names                                 | Names made without the topic are dropped before the system looks them up, so they cost almost nothing                  | a flood of names without the topic costs nothing                                    |
| Flood of names that never answer                    | At most 64 devices kept and 16 connections; the oldest one that never answered makes room, so a real one still gets in | a flood of dead peers that know the topic stays bounded and a real one gets through |
| Too many services                                   | bare-bonjour keeps at most 64 up and 64 waiting; a freed slot goes to the one that waited longest                      | at most 64 services wait, and the longest waiting goes up first                     |
| Fake or replayed knocks                             | A knock needs the topic; even a valid one wakes a given-up device at most once per 10 s                                | bad knocks are ignored; a knock clears a failed peer at most once per timeout       |
| Copied name                                         | Never becomes a connection: the copier can't send the topic proof, and its key is refused for a while                  | a replayed name never yields a connection                                           |
| Connects but never proves the topic                 | Loses its slot within 10 s                                                                                             | a peer that never proves the topic loses its slot within the timeout                |
| Unsolicited connections                             | None possible: no connection is accepted that wasn't dialled, and stream ids need the topic                            | stream ids need the topic, not just the public nonces                               |
| Public or loopback addresses                        | Dropped; only private and link-local addresses are used                                                                | up passes each private range and drops public and loopback addresses                |
| Malformed records                                   | Dropped without crashing                                                                                               | hostile services are dropped without a throw                                        |
| Lists that grow forever                             | Refused devices, refused keys and pending knocks capped at 256 each; the oldest goes first                             | held knocks are evicted one at a time                                               |
| Forged knock of the right size                      | Rejected, but each one costs a hash; there is no rate limit                                                            | none                                                                                |
| Flood of the system's mDNS service, or jammed Wi-Fi | Not stopped: no code can                                                                                               | none                                                                                |

## Testing

```
npm test
```

To watch two devices link, run the example on each, on the same Wi-Fi:

```
bare example/hello.js
```

Each prints the other's id and its hello within a second or two.

## Spec

[SPEC.md](SPEC.md) explains how discovery, the knock, the handshake and the limits work.

## License

Apache-2.0
