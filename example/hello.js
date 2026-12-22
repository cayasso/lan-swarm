const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const LanSwarm = require('..')

const topic = crypto.hash(b4a.from(Bare.argv[2] || 'lan-swarm-example'))
const keyPair = crypto.keyPair()
const me = b4a.toString(keyPair.publicKey, 'hex').slice(0, 8)

const lan = new LanSwarm({ keyPair, topic })

lan.on('connection', (conn) => {
  const peer = b4a.toString(conn.remotePublicKey, 'hex').slice(0, 8)

  console.log('linked:', peer)
  conn.write(b4a.from('hello from ' + me))
  conn.on('data', (data) => console.log(peer + ':', b4a.toString(data)))
  conn.on('close', () => console.log('gone:', peer))
})

lan.on('update', () => console.log('status:', JSON.stringify(lan.status())))

lan.start().then(() => console.log('me:', me))
