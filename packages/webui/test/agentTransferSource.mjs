// A real `.fwagent` package of `main` from another installation, for import tests: an owned
// file-mode Main whose scripted model stores an Agent-owned secret and creates a timer in a
// Session with history, plus a large Agent file so the upload takes several parts. The package
// is exported with the real transfer routes and written to `path`.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { responsesHistory } from './ctlModelCalls.mjs'

const ctl = (id, command) => ({ type: 'function_call', call_id: id, name: 'ctl', arguments: JSON.stringify({ command }) })

/** Exports `main` from a new file-mode installation to `path`; returns what the package holds. */
export async function buildMainPackage(path, { fileBytes = 3_500_000 } = {}) {
  const provider = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    const done = responsesHistory(body).filter(item => item.type === 'function_call_output').length
    // Auxiliary requests (no tools) get a plain answer; the turn stores a secret, creates a timer, then replies.
    const output = !body.tools?.length ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Field notes' }] }]
      : done === 0 ? [ctl('secret', 'secret add field-api-token --value synthetic-field-token --description "Field data service"')]
        : done === 1 ? [ctl('timer', 'timer create --after-seconds 86400 Check the field data upload')]
          : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Planning done.' }] }]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'r' + done, output, usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n\n')
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const host = await createHostFixture('transfer-source', { env: {} })
  try {
    await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} }, sessionAutoTitle: false, vector: false }))
    await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${provider.address().port}`, apiKey: 'fixture', models: ['wire'], contextLimit: 100000 } } }))
    // A large Agent file, so the package spans several 1 MiB upload parts.
    await mkdir(join(host.work, 'notes'), { recursive: true })
    await writeFile(join(host.work, 'notes/field-data.bin'), randomBytes(fileBytes))
    await host.start()
    assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'planning' })).status, 200)
    assert.equal((await host.api('POST', '/api/sessions/planning/message', { text: 'Set up the field data checks.' })).status, 202)
    await until(async () => JSON.stringify((await host.api('GET', '/api/sessions/planning/history')).body).includes('Planning done.'), 'the planning turn', 30_000)
    const timers = (await host.api('GET', '/api/timers')).body.timers
    assert.equal(timers.length, 1, JSON.stringify(timers))

    const created = await host.api('POST', '/api/agent-transfers', { requestId: randomUUID(), operation: 'export', mode: 'backup', agent: 'main' })
    assert.equal(created.status, 202, JSON.stringify(created.body))
    const job = await until(async () => {
      const current = (await host.api('GET', `/api/agent-transfers/${created.body.id}`)).body
      assert.notEqual(current.state, 'failed', JSON.stringify(current.error))
      return current.state === 'ready' ? current : null
    }, 'the export', 60_000)
    const content = await fetch(`${host.origin}/api/agent-transfers/${job.id}/content`, { headers: { authorization: 'Bearer ' + host.token } })
    assert.equal(content.status, 200)
    const bytes = Buffer.from(await content.arrayBuffer())
    await writeFile(path, bytes)
    return { bytes: bytes.length, sha256: job.sha256, report: job.report, secret: 'field-api-token', session: 'planning', timers: 1 }
  } finally {
    try { await host.stop() } finally { provider.close(); await host.cleanup() }
  }
}
