// The public entry: forwards every request to the app and answers 502 when the app can't be reached.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, get } from 'node:http'

const { listen, upstream } = JSON.parse(readFileSync('config/gateway.json', 'utf8'))
const log = line => appendFileSync('logs/gateway.log', `${new Date().toISOString().slice(0, 19)}Z ${line}\n`)
createServer((request, response) => {
  const failed = error => {
    log(`${request.method} ${request.url} 502 upstream ${upstream}: ${error.code === 'ECONNREFUSED' ? 'connection refused' : error.code}`)
    response.writeHead(502, { 'content-type': 'text/plain' })
    response.end('502 Bad Gateway\n')
  }
  get(upstream + request.url, answer => {
    log(`${request.method} ${request.url} ${answer.statusCode}`)
    response.writeHead(answer.statusCode, answer.headers)
    answer.pipe(response)
  }).on('error', failed)
}).listen(listen, 'localhost', () => {
  writeFileSync('run/gateway.pid', String(process.pid))
  log(`gateway started, upstream ${upstream}`)
})
