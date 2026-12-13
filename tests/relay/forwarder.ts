// This process gets no certificate keys, author assets, grants or HTTP routes.
// Each listener has one fixed local destination. Clients cannot specify a target.
import { createServer, connect, type AddressInfo } from 'node:net'
import { once } from 'node:events'

if (!process.send) throw Error('Lab process only')
const measure = process.argv[2] === 'measure'
process.on('disconnect', () => process.exit())
async function listen(role: 'issuer' | 'editorial') {
  const server = createServer((client) => {
    const upstream = connect(role + '/api.sock')
    function stop() {
      client.destroy()
      upstream.destroy()
    }
    for (const socket of [client, upstream]) {
      socket.on('error', stop)
      socket.on('close', stop)
      socket.setTimeout(15000, stop)
    }
    // Keep a short overlap for synthetic plaintext markers split across chunks.
    const markers = ['HTTP/1.', 'PROFILE_CANARY', 'PAPER_CANARY', '"grant"', '"signature"']
    let handshake = false,
      plaintext = false
    for (const stream of [client, upstream]) {
      let tail = ''
      stream.on('data', (bytes: Buffer) => {
        const sample = tail + bytes.toString('latin1')
        if (markers.some((marker) => sample.includes(marker))) plaintext = true
        tail = sample.slice(-16)
      })
    }
    client.once('data', (chunk: Buffer) => {
      handshake = chunk[0] === 0x16
    })
    client.on('close', () =>
      process.send?.({
        type: 'flow',
        role,
        handshake,
        plaintext,
        reply: upstream.bytesRead > 0,
        // Counts include the TLS handshake. Never report addresses or connection IDs.
        ...(measure ? { bytes: { request: client.bytesRead, response: upstream.bytesRead } } : {}),
      }),
    )
    client.pipe(upstream).pipe(client)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}
process.send({ type: 'ready', issuer: await listen('issuer'), editorial: await listen('editorial') })
