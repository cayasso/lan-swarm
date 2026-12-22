# Examples

Run with [Bare](https://github.com/holepunchto/bare), on two machines on the same Wi-Fi or in two terminals on one. Both run until Ctrl+C.

## hello.js

Joins a topic, links with every device on the network that joined the same one, and says hello over each link.

```
bare example/hello.js [topic]
```

The topic is the hash of the word given, `lan-swarm-example` by default. Run it with another word in a third terminal to see that it links with neither.
