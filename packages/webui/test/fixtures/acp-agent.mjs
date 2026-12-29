// Stdio agent for the Chat controls fixture. Each process starts with the first model again.
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const sessionId = 'agent-session'
const update = data => console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: data } }))
const control = process.env.ACP_TEST_CONTROL
let model = 'swift', effort = 'default', atlasOptions
const select = (id, category, currentValue, values) => ({
  id, category, type: 'select', name: id, currentValue,
  options: Object.entries(values).map(([value, name]) => ({ value, name })),
})
const options = () => ({ configOptions: [
  select('family', 'model', model, { swift: 'Swift', atlas: 'Atlas' }),
  select('effort', 'thought_level', effort, model === 'swift' ? { default: 'Default', low: 'Low' } : atlasOptions),
  select('mode', 'mode', 'default', { default: 'Default', plan: 'Plan' }),
] })
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  const reply = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
  if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } })
  if (method === 'session/new' || method === 'session/resume') {
    const server = params.mcpServers[0]
    const client = new Client({ name: 'chat-controls', version: '1' })
    const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]))
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }))
    await client.listTools()
    await client.close()
    const settings = await (await fetch(control + '/settings')).json()
    atlasOptions = settings.atlasOptions
    reply({ sessionId, ...(settings.retired ? { configOptions: [] } : options()) })
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'family') model = params.value
    if (params.configId === 'effort') effort = params.value
    reply(options())
  }
  if (method === 'session/prompt') {
    update({ sessionUpdate: 'usage_update', used: 12500, size: 50000, cost: { amount: 0.45, currency: 'EUR' } })
    const response = await fetch(`${control}/prompt?model=${model}&effort=${effort}`, { method: 'POST', body: JSON.stringify(params.prompt) })
    const { text, usage, hold } = await response.json()
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    if (hold) await fetch(`${control}/commit`)
    reply({ stopReason: 'end_turn', usage })
  }
}
