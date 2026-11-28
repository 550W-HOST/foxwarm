import { createServer as http } from 'node:http'
import { createServer as https } from 'node:https'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Identical leaf, key and model-list handler. Only the second TLS port sends the issuer.
export function serveChains(dir) {
  const read = file => readFileSync(join(dir, file))
  const key = read('leaf.key'), leaf = read('leaf.pem'), intermediate = read('issuer.pem')
  const der = read('issuer.der')
  const stats = { aiaConnections: 0, issuerResponses: 0, leafConnections: 0, leafResponses: 0, fullResponses: 0 }
  const aia = http((req, res) => {
    if (req.url !== '/models') return res.writeHead(404).end()
    stats.issuerResponses++
    res.writeHead(200, { 'content-type': 'application/pkix-cert', connection: 'close' }).end(der)
  })
  aia.on('connection', () => stats.aiaConnections++)
  aia.listen(8081)
  for (const [port, full] of [[8443, false], [8444, true]]) {
    const server = https({ key, cert: full ? Buffer.concat([leaf, intermediate]) : leaf }, (req, res) => {
      if (req.url !== '/models') return res.writeHead(404).end()
      stats[full ? 'fullResponses' : 'leafResponses']++
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'chain-control' }] }))
    })
    if (!full) server.on('connection', () => stats.leafConnections++)
    server.listen(port)
  }
  return stats
}
