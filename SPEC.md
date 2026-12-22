# bare-bonjour and lan-swarm: how they work

## Overview

Devices on the same Wi-Fi or local network find each other and talk directly, with no internet and no server. Only devices that share a **topic**, a 32-byte secret the app picks, connect to each other.

| Layer                                          | Its job                                                                                                               |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| lan-swarm                                      | Finds the devices on a topic, connects them, checks both sides, and gives the app one encrypted connection per device |
| bare-bonjour                                   | One API on every platform to announce a device and find others: `advertise()`, `browse()`                             |
| bare-bonjour-apple, -android, -linux, -windows | Each talks to the mDNS service its system already runs                                                                |

Bonjour only says where a device is. The data never goes over Bonjour: it goes straight to the other device over UDX, encrypted with Noise.

## Architecture

Two paths leave each device: one to find the others, one to talk to them.

```mermaid
flowchart TD
    app["Your app"] --> ls["lan-swarm"]
    ls -->|find devices| bb["bare-bonjour"]
    bb --> pf["bare-bonjour-apple, -android, -linux or -windows"]
    pf --> sys["The system's mDNS service"]
    sys --> mdns(["mDNS on the local network"])
    ls -->|talk to them| noise["Noise encryption"]
    noise --> udx["UDX, one socket"]
    udx --> udp(["Direct UDP to the other device"])
```

## bare-bonjour

bare-bonjour announces a device on the network and finds the others, the same way on every platform.

- `advertise({ type, name, port, txt })` announces a service. It emits `advertise` with the final name, since the system may rename it on a conflict.
- `browse({ type, filter })` finds services of a type. It emits `up` with `{ name, type, host, addresses, port, txt }`, and `down` with `{ name, type }`.
- `filter(name)` sees each name before the system looks it up. Returning false ignores it at no cost.
- The type is `_<type>._udp`. Each app passes its own; lan-swarm uses its tag.
- `suspend()` and `resume()` follow the app to the background and back, where phones lose their sockets.

```mermaid
sequenceDiagram
    participant App
    participant BB as bare-bonjour
    participant Sys as System mDNS service
    App->>BB: browse with a type and a filter
    BB->>Sys: browse _type._udp
    Sys->>BB: a name appears
    Note over BB: filter(name) false drops it here, before any lookup
    BB->>Sys: look the name up
    Sys->>BB: host, port, txt, addresses
    Note over BB: keeps local addresses only, at most 64 services
    BB->>App: up
    Sys->>BB: the name is gone
    BB->>App: down
```

## Platform backends

Each platform has its own small package, and each uses the mDNS service the system already runs. An app loads only the one for its platform.

| Platform   | Package              | System API                | What the app needs                                                                                       |
| ---------- | -------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------- |
| iOS, macOS | bare-bonjour-apple   | Apple's `dns_sd.h`        | The type in `NSBonjourServices` and a reason in `NSLocalNetworkUsageDescription`; iOS asks the user once |
| Android    | bare-bonjour-android | `NsdManager`              | `INTERNET`, `ACCESS_NETWORK_STATE`, `CHANGE_WIFI_MULTICAST_STATE`; `ACCESS_LOCAL_NETWORK` from API 37    |
| Linux      | bare-bonjour-linux   | Avahi over D-Bus          | `avahi-daemon` running                                                                                   |
| Windows    | bare-bonjour-windows | The DNS-SD API in Windows | Windows 10 version 1809 or later                                                                         |
| Other      | none                 | none                      | lan-swarm reports `unsupported`                                                                          |

## lan-swarm: from discovery to a link

Two devices find each other's names, say hello, encrypt the connection, and prove they both know the topic. Only then does the app get a connection.

```mermaid
sequenceDiagram
    participant A as Device A
    participant B as Device B
    Note over A,B: Both announce a name made with the topic, and look for others
    Note over A: Bonjour finds B
    A->>B: knock
    B->>A: knock
    A->>B: Noise message 1
    B->>A: Noise message 2
    A->>B: Noise message 3
    Note over A,B: Each now knows the other's key
    A->>B: topic proof
    B->>A: topic proof
    Note over A,B: Both emit 'connection'
```

- **The knock** is a 28-byte message that says "I'm here, connect back". The reply still goes only to the address Bonjour gave.
- **One connection, not two.** Its ids come from both devices' names, so both ends meet in the same UDX stream.
- **Noise** encrypts the connection and proves each device's key, as in hyperswarm. The device with the smaller id starts it, and waits for the other's knock first, so its first message is not lost.
- **The topic proof** is the first message each side sends. A device that copied someone's name can't make it, so it never connects.
- Then `shouldConnect` can refuse the key. If two connections form between the same pair, both devices keep the same one.

## Security model

Anyone on the network can read Bonjour and answer it. So lan-swarm trusts nothing it hears there until the connection itself proves it.

| Someone on the network tries to            | What stops it                                                           |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| Learn the topic                            | The topic never goes on the network                                     |
| Copy a device's name to connect            | Without the topic they can't send the proof, so they never connect      |
| Send a fake knock                          | Only a device with the topic can make one                               |
| Make a device connect somewhere else       | A device connects only to the address Bonjour gave for that name        |
| Point a device at an internet address      | Only private and link-local addresses are used                          |
| Flood the network with names               | Foreign names are ignored before any lookup, and every list has a limit |
| Connect with the topic but an unwanted key | `shouldConnect` sees the proven key and can refuse it                   |

They can still see that a device runs the app, and its local address.

Every secret value comes from one key, hash(ns 0, the tag, the topic). Hashes are BLAKE2b; ns n is hypercore-crypto's `namespace('lan-swarm', 6)[n]`.

| Value       | Made from                                                                           |
| ----------- | ----------------------------------------------------------------------------------- |
| Name        | A random 8-byte id, then 16 bytes of hash(key, ns 1, id)                            |
| Knock       | `lsk3`, the sender's id, then 16 bytes of hash(key, ns 2, sender, receiver)         |
| Stream ids  | 4 bytes of hash(key, ns 3, from id, to id), little-endian                           |
| Topic proof | hash(key, ns 4 from the initiator or ns 5 from the responder, Noise handshake hash) |

## Spam and DoS protection

See [the table in the README](README.md#spam-and-dos-protection).

## Lifecycle

The swarm runs only while the user wants it on and the app is in the foreground.

```mermaid
stateDiagram-v2
    [*] --> Off
    Off --> Up: start()
    Up --> Off: stop()
    Up --> Suspended: suspend()
    Suspended --> Up: resume()
    Up --> Up: setTopic()
    Off --> Destroyed: destroy()
    Up --> Destroyed: destroy()
    Suspended --> Destroyed: destroy()
```

- `start()` and `stop()` are what the user wants. `suspend()` and `resume()` follow the app to the background and back.
- `setTopic()` drops the old topic's connections and starts again under a new name.
- `state` is `on` while up, `unauthorized` when the app may not use the local network, `unavailable` when Bonjour failed, and `off` or `unsupported` otherwise.

## Limits and recovery

A device keeps a limited amount about others, so a crowded network can't overwhelm it. While offline, it keeps trying any device it can still see.

| Limit                                  | Value                                        |
| -------------------------------------- | -------------------------------------------- |
| Connections open at once               | 16 (`maxPeers`)                              |
| Devices on the topic it keeps track of | 64                                           |
| Silence before a connection closes     | 10 s (`timeout`), with a keepalive every 5 s |

- **A knock gets lost:** it is sent again after 200 ms.
- **A connection drops:** it is tried again once. One that worked for a while earns another try later.
- **Two devices gave up on each other:** while offline, each knocks again every 10 s, as long as it still sees the other.
- **Bonjour itself fails, as when the system restarts it:** the connections stay up, and the device advertises and browses again every 10 s until it works.
- **Bonjour briefly loses a device:** the connection stays up. Only silence on the connection closes it.

## Testing

Every package runs its tests on CI for each platform it supports.

| Package              | CI platforms         |
| -------------------- | -------------------- |
| lan-swarm            | darwin, linux, win32 |
| bare-bonjour         | darwin, linux, win32 |
| bare-bonjour-apple   | darwin, ios          |
| bare-bonjour-android | android              |
| bare-bonjour-linux   | linux                |
| bare-bonjour-windows | win32                |

On real devices, an iPhone, a Mac and a Linux machine linked in about a second, and relinked after a restart. Windows and Android are not tried on a device yet.

To watch two machines link, run `bare example/hello.js` on each, on the same network.
