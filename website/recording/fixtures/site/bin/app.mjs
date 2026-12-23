// The Tidepool site itself.
import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const { port, version } = JSON.parse(readFileSync('config/app.json', 'utf8'))
const log = line => appendFileSync('logs/app.log', `${new Date().toISOString().slice(0, 19)}Z ${line}\n`)
createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' })
  response.end(`<!doctype html><title>Tidepool</title><h1>Tidepool ${version}</h1>`)
}).listen(port, 'localhost', () => log(`tidepool ${version} listening on localhost:${port}`))
