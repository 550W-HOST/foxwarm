// Manual qualification of the Claude Code ACP profile: the pinned claude-agent-acp release with
// the Claude Code CLI it bundles, against a scripted local Messages API gateway and an owned real
// Main. It needs no Anthropic account and never reads the account's Claude Code configuration.
// Run it when the pinned adapter changes:
//   node packages/webui/test/mainHostAcpClaude.e2e.mjs
// FOXWARM_CLAUDE_ACP_ADAPTER selects an installed adapter; otherwise the pinned release is
// installed with npm into FOXWARM_CLAUDE_ACP_CACHE (default: the temporary directory).
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'

const profile = await readFile(new URL('../../../dotnet/Foxwarm/Sessions/External/ClaudeProfile.cs', import.meta.url), 'utf8')
const pinned = /AdapterVersion = "([^"]+)"/.exec(profile)[1]

async function adapterExecutable() {
  if (process.env.FOXWARM_CLAUDE_ACP_ADAPTER) return process.env.FOXWARM_CLAUDE_ACP_ADAPTER
  const cache = join(process.env.FOXWARM_CLAUDE_ACP_CACHE || join(tmpdir(), 'foxwarm-claude-acp'), pinned)
  const binary = join(cache, 'node_modules/.bin/claude-agent-acp')
  if (await stat(binary).catch(() => null)) return binary
  await mkdir(cache, { recursive: true })
  execFileSync('npm', ['install', '--prefix', cache, '--no-audit', '--no-fund', '@agentclientprotocol/claude-agent-acp@' + pinned], { stdio: 'inherit' })
  return binary
}

const adapter = await adapterExecutable()
const version = execFileSync(adapter, ['--version'], { encoding: 'utf8' }).trim()
assert.equal(version, pinned, 'adapter release')
console.log('Qualifying claude-agent-acp ' + version)

// Scripted Messages API gateway. Each turn's steps are keyed by the marker in its user input;
// the step index is the number of tool results since that input. Requests without tools (side
// requests) get a short text.
const requests = [], failures = [], steps = new Map()
let messageCount = 0
const gateway = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const bytes of request) raw += bytes
    const json = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
    if (request.method !== 'POST' || !request.url.startsWith('/v1/messages')) return json(404, { type: 'error', error: { type: 'not_found_error', message: 'not scripted' } })
    if (request.url.includes('count_tokens')) return json(200, { input_tokens: 1000 })
    const body = JSON.parse(raw)
    const id = 'msg_qualify_' + String(++messageCount).padStart(4, '0')
    let step = { text: 'Qualification title' }
    if (body.tools?.length) {
      requests.push(body)
      const messages = body.messages || []
      let start = -1, key = null
      messages.forEach((message, index) => {
        const texts = typeof message.content === 'string' ? [message.content] : (message.content || []).filter(block => block.type === 'text').map(block => block.text)
        for (const text of texts) {
          const marker = /CLAUDE-QUALIFY:(\w+)/.exec(text)
          if (message.role === 'user' && marker) { start = index; key = marker[1] }
        }
      })
      const results = messages.slice(start + 1).flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'tool_result') : [])
      step = steps.get(key)?.[results.length] ?? { text: 'CLAUDE-UNSCRIPTED' }
      // Runs once, before the model's answer: for example input sent while the turn runs.
      if (step.before && !step.started) { step.started = true; await step.before() }
    }
    if (step.status) {
      response.writeHead(step.status, { 'content-type': 'application/json', 'retry-after': '0' })
      response.end(JSON.stringify({ type: 'error', error: { type: step.status === 429 ? 'rate_limit_error' : 'api_error', message: 'qualification failure ' + step.status } }))
      return
    }
    const block = step.tool
      ? { type: 'tool_use', id: 'toolu_' + id, name: step.tool, input: step.input || {} }
      : { type: 'text', text: step.text }
    const stopReason = step.tool ? 'tool_use' : 'end_turn'
    const usage = { input_tokens: 1234, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    if (!body.stream) return json(200, { id, type: 'message', role: 'assistant', model: body.model, content: [block], stop_reason: stopReason, stop_sequence: null, usage })
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const event = (name, data) => response.write('event: ' + name + '\ndata: ' + JSON.stringify({ type: name, ...data }) + '\n\n')
    event('message_start', { message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } })
    if (block.type === 'text') {
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } })
    } else {
      event('content_block_start', { index: 0, content_block: { ...block, input: {} } })
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
    }
    event('content_block_stop', { index: 0 })
    event('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } })
    event('message_stop', {})
    response.end()
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening')

const env = {
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + gateway.address().port,
  ANTHROPIC_API_KEY: 'qualification-gateway-key',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_MAX_RETRIES: '0',
  DISABLE_AUTOUPDATER: '1',
}
const fixture = await createHostFixture('acp-claude', { env })
try {
  // Claude Code keeps its configuration and transcripts in the fixture.
  const claudeConfig = join(fixture.root, 'claude-config')
  await mkdir(claudeConfig, { recursive: true })
  env.CLAUDE_CONFIG_DIR = claudeConfig
  const config = join(fixture.data, 'state/config.yaml')
  await writeFile(config, (await readFile(config, 'utf8')) + `claudeCode:\n  adapter: ${JSON.stringify(adapter)}\n`)
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
  await mkdir(join(fixture.data, 'agents/main/memory'), { recursive: true })
  await writeFile(join(fixture.data, 'agents/main/memory/QUALIFY.md'), 'CLAUDE-APPEND-MARKER\n<foxwarm-if runtime="claude-code">\nCLAUDE-CONDITIONAL-MARKER\n</foxwarm-if>\n')
  await fixture.start()
  const setup = await fixture.api('GET', '/api/setup/status')
  assert.equal(setup.body.capabilities?.claudeCode?.available, true, JSON.stringify(setup.body.capabilities))

  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'claude-qualify', runtime: 'claude-code' })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const route = '/api/sessions/' + encodeURIComponent(created.body.sessionId)
  const effect = join(fixture.work, 'claude-effect.txt')

  async function turn(key, script, text = 'CLAUDE-QUALIFY:' + key) {
    steps.set(key, script)
    const before = requests.length
    const sent = await fixture.api('POST', route + '/message', { text })
    assert.equal(sent.status, 202, JSON.stringify(sent.body))
    const state = await until(async () => {
      if (failures.length) throw new Error(failures.join('\n'))
      const result = (await fixture.api('GET', route + '/history')).body
      return !result.session.busy && result.session.externalRuntime?.status !== 'running' && requests.length > before && result
    }, key, 120000)
    return { state, requests: requests.slice(before) }
  }
  const summary = 'Qualification step'
  const resultsOf = bodies => bodies.flatMap(body => (body.messages || []).flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'tool_result') : []))
  const resultText = (bodies, id) => JSON.stringify(resultsOf(bodies).find(block => block.tool_use_id === id)?.content)

  const first = await turn('one', [
    { tool: 'Bash', input: { command: 'id > ' + join(fixture.root, 'native.txt') } },
    { tool: 'mcp__foxwarm__write', input: { filePath: effect, content: 'CLAUDE-EFFECT' } },
    { tool: 'mcp__foxwarm__edit', input: { filePath: effect, edits: [{ oldText: 'CLAUDE-EFFECT', newText: 'CLAUDE-EDITED' }] } },
    { tool: 'mcp__foxwarm__ctl', input: { command: 'tool search @query --limit 1', values: { query: 'write' }, summary } },
    { text: 'CLAUDE-DONE-one' },
  ])
  // Declared tools: Foxwarm's only. Claude Code also sends a deferred-loading placeholder, as it
  // did before the ACP runtime; it is not callable.
  const declared = first.requests[0].tools.filter(tool => !(tool.name === 'DeferredToolPlaceholder' && tool.defer_loading)).map(tool => tool.name)
  assert.deepEqual(declared.filter(name => !name.startsWith('mcp__foxwarm__')), [], 'native tools declared: ' + declared.join(' '))
  for (const name of ['mcp__foxwarm__ctl', 'mcp__foxwarm__write', 'mcp__foxwarm__edit', 'mcp__foxwarm__read']) assert(declared.includes(name), name + ' declared: ' + declared.join(' '))
  const system = JSON.stringify(first.requests[0].system)
  assert(system.includes('CLAUDE-APPEND-MARKER') && system.includes('CLAUDE-CONDITIONAL-MARKER'), 'instruction snapshot appended')
  const ids = first.requests.map(body => body.messages.at(-1)).flatMap(message => Array.isArray(message.content) ? message.content : []).filter(block => block.type === 'tool_result').map(block => block.tool_use_id)
  assert.match(resultText(first.requests, ids[0]), /No such tool|not available|error/i, 'Bash is unavailable')
  await assert.rejects(stat(join(fixture.root, 'native.txt')), 'Bash did not run')
  assert.equal(await readFile(effect, 'utf8'), 'CLAUDE-EDITED', 'Foxwarm write and edit took effect once')
  assert(!/error/i.test(resultText(first.requests, ids[3]) || 'missing'), 'ctl with values: ' + resultText(first.requests, ids[3]))
  assert(JSON.stringify(first.state.messages).includes('CLAUDE-DONE-one'))
  const checkpoint = first.state.session.externalRuntime
  assert.equal(checkpoint?.status, 'complete', JSON.stringify(first.state.session))
  assert.equal(checkpoint?.agentVersion, pinned)

  // A new process resumes the transcript with a new credential and the instructions again.
  const second = await turn('two', [
    { tool: 'mcp__foxwarm__read', input: { filePath: effect } },
    { text: 'CLAUDE-DONE-two' },
  ])
  assert(JSON.stringify(resultsOf(second.requests)).includes('CLAUDE-EDITED'), 'resumed read')
  assert(second.requests[0].messages.some(message => JSON.stringify(message.content).includes('CLAUDE-QUALIFY:one')), 'resumed history')
  assert(JSON.stringify(second.requests[0].system).includes('CLAUDE-APPEND-MARKER'), 'instructions on resume')
  assert.equal(second.state.session.externalRuntime?.status, 'complete')

  // Input sent while a turn runs reaches the model in the next Foxwarm tool result, also after a
  // large text result, and opens no further turn. Every result shows the model the formatted text,
  // not structuredContent JSON.
  const small = join(fixture.work, 'claude-small.txt'), large = join(fixture.work, 'claude-large.txt')
  await writeFile(small, 'CLAUDE-SMALL-RESULT\n')
  await writeFile(large, Array.from({ length: 300 }, (_, line) => 'CLAUDE-LARGE-' + String(line).padStart(4, '0') + ' ' + '狐'.repeat(100)).join('\n'))
  const send = text => async () => assert.equal((await fixture.api('POST', route + '/message', { text })).status, 202)
  const steered = await turn('steer', [
    { before: send('CLAUDE-STEER-ONE'), tool: 'mcp__foxwarm__read', input: { filePath: small } },
    { before: send('CLAUDE-STEER-TWO'), tool: 'mcp__foxwarm__read', input: { filePath: large } },
    { tool: 'mcp__foxwarm__read', input: { filePath: small } },
    { text: 'CLAUDE-DONE-steer' },
  ])
  const reads = resultsOf(steered.requests.slice(-1)).slice(-3).map(block => JSON.stringify(block.content))
  assert(reads[2].includes('CLAUDE-SMALL-RESULT\\n---\\nFile has 1 line.') && !reads[2].includes('\\"output\\"'), 'formatted text of a plain result: ' + reads[2].slice(0, 800))
  assert(reads[0].includes('CLAUDE-SMALL-RESULT') && reads[0].includes('CLAUDE-STEER-ONE'), 'input after a small result: ' + reads[0].slice(0, 800))
  assert(reads[1].includes('CLAUDE-LARGE-0299') && reads[1].includes('CLAUDE-STEER-TWO'), 'input after a large result: ' + reads[1].slice(0, 400) + ' … ' + reads[1].slice(-800))
  const steeredText = JSON.stringify(steered.state.messages)
  for (const marker of ['CLAUDE-STEER-ONE', 'CLAUDE-STEER-TWO']) assert.equal(steeredText.split(marker).length, 2, marker + ' recorded once')
  assert(steeredText.indexOf('CLAUDE-STEER-TWO') < steeredText.indexOf('CLAUDE-DONE-steer') && !steeredText.includes('CLAUDE-UNSCRIPTED'), 'no further turn')
  assert.equal(steered.state.session.externalRuntime?.status, 'complete')

  // A leading slash reaches the model as text instead of running a command.
  const slash = await turn('three', [{ text: 'CLAUDE-DONE-three' }], '/security-review CLAUDE-QUALIFY:three')
  const lastUser = JSON.stringify(slash.requests[0].messages.filter(message => message.role === 'user' && JSON.stringify(message.content).includes('CLAUDE-QUALIFY:three')).at(-1))
  assert(lastUser.includes('/security-review CLAUDE-QUALIFY:three'), 'slash text kept: ' + lastUser.slice(0, 400))
  assert.equal(slash.state.session.externalRuntime?.status, 'complete')

  // The adapter offers aliases, then reports the concrete model at init and on usage updates.
  const options = checkpoint.configOptions
  assert(options.model.options.some(choice => choice.value === 'sonnet'), JSON.stringify(options))
  assert.equal(options.mode, undefined)
  assert.equal((await fixture.api('POST', route + '/acp-model', { model: 'sonnet' })).status, 200)
  const switched = await turn('switch', [{ text: 'CLAUDE-DONE-switch' }])
  const changed = switched.state.session.externalRuntime
  assert.match(switched.requests[0].model, /sonnet/)
  assert.equal(changed.configOptions.model.currentValue, 'sonnet')
  assert.notEqual(changed.model, 'default')
  assert(changed.configOptions.thoughtLevel.options.some(choice => choice.value === 'low'))
  assert.equal((await fixture.api('POST', route + '/acp-model', { thoughtLevel: 'low' })).status, 200)
  const effort = await turn('effort', [{ text: 'CLAUDE-DONE-effort' }])
  assert.equal(effort.state.session.externalRuntime.thoughtLevel, 'low')
  assert.match(effort.requests[0].model, /sonnet/)
  assert.equal(effort.requests[0].output_config?.effort, 'low')
  assert(effort.state.session.externalRuntime.lastResult.usage.inputTokens > 0)
  assert.equal(effort.state.session.externalRuntime.lastResult.cost.currency, 'USD')

  // A model error interrupts the turn; the adapter's streamed copy of it is not kept as text.
  const failed = await turn('four', [{ status: 429 }])
  assert.equal(failed.state.session.externalRuntime?.status, 'interrupted', JSON.stringify(failed.state.session))
  const messages = JSON.stringify(failed.state.messages)
  assert(messages.includes('Claude Code reported an error'), 'error reported')
  const partial = failed.state.messages.filter(message => message.__meta?.runtimePartial)
  assert(!JSON.stringify(partial).includes('qualification failure'), 'error copy dropped: ' + JSON.stringify(partial))
  console.log(JSON.stringify({ adapter: version, cli: checkpoint?.cliVersion, declared: declared.length, model: checkpoint?.model }))
  await fixture.stop()
  console.log('claude-agent-acp ' + version + ' qualified')
} catch (error) {
  await fixture.retainDiagnostics()
  throw error
} finally {
  await fixture.cleanup()
  gateway.close()
}
