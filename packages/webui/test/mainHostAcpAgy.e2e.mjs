// Manual qualification of the Antigravity ACP profile: a real `agy` against a scripted local model
// gateway and an owned real Main. It needs no Google account. Run it when agy changes:
//   node packages/webui/test/mainHostAcpAgy.e2e.mjs
// FOXWARM_AGY_EXECUTABLE selects an installed agy; otherwise the current release is downloaded
// from the public manifest into FOXWARM_AGY_CACHE (default: the temporary directory) and its
// SHA-512 is verified.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { createHostFixture, until } from './mainHostFixture.mjs'

const MANIFEST = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json'

// An RGB PNG of random pixels, well over agy's 10 KiB inline limit.
function noisePng(width, height) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4)
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])))
    return Buffer.concat([head, data, tail])
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8)
  const rows = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), randomBytes(width * 3)])))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

async function agyExecutable() {
  if (process.env.FOXWARM_AGY_EXECUTABLE) return process.env.FOXWARM_AGY_EXECUTABLE
  const manifest = await (await fetch(MANIFEST)).json()
  const cache = join(process.env.FOXWARM_AGY_CACHE || join(tmpdir(), 'foxwarm-agy'), manifest.version)
  const binary = join(cache, 'agy')
  if (await stat(binary).catch(() => null)) return binary
  await mkdir(cache, { recursive: true })
  const archive = Buffer.from(await (await fetch(manifest.url)).arrayBuffer())
  assert.equal(createHash('sha512').update(archive).digest('hex'), manifest.sha512, 'agy release checksum')
  await writeFile(join(cache, 'agy.tar.gz'), archive)
  execFileSync('tar', ['xzf', join(cache, 'agy.tar.gz'), '-C', cache])
  await rename(join(cache, 'antigravity'), binary)
  await chmod(binary, 0o700)
  return binary
}

const agy = await agyExecutable()
const version = execFileSync(agy, ['--version'], { encoding: 'utf8' }).trim()
console.log('Qualifying agy ' + version)

// Scripted Gemini-format gateway. Each turn's steps are keyed by the marker in its user input;
// the step index is the number of function responses since that input.
const requests = [], failures = [], steps = new Map()
// agy reads images only for models it knows to be multimodal.
const MODEL = 'gemini-3-pro-preview'
const alternate = 'gemini-4-neon'
const modelRequests = []
const gateway = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const bytes of request) raw += bytes
    if (request.method === 'GET' && /models/.test(request.url)) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ models: [MODEL, alternate].map(id => ({ name: 'models/' + id, displayName: id, supportedGenerationMethods: ['generateContent', 'streamGenerateContent'], inputTokenLimit: 1000000, outputTokenLimit: 65536 })) }))
      return
    }
    if (!/generateContent|streamGenerateContent/.test(request.url)) {
      if (/countTokens/.test(request.url)) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"totalTokens":10}'); return }
      response.writeHead(404, { 'content-type': 'application/json' }); response.end('{"error":{"code":404,"message":"not scripted"}}'); return
    }
    const body = JSON.parse(raw)
    let part = { text: 'Qualification title' }
    if (body.tools) {
      requests.push(body)
      modelRequests.push(request.url)
      const contents = body.contents || []
      let start = -1, key = null
      contents.forEach((content, index) => {
        for (const item of content.parts || []) {
          const marker = /AGY-QUALIFY:(\w+)/.exec(item.text || '')
          if (content.role === 'user' && marker) { start = index; key = marker[1] }
        }
      })
      const responses = contents.slice(start + 1).flatMap(content => (content.parts || []).filter(item => item.functionResponse))
      const step = steps.get(key)?.[responses.length] ?? { text: 'AGY-UNSCRIPTED' }
      // Runs once, before the model's answer: for example input sent while the turn runs.
      if (step.before && !step.started) { step.started = true; await step.before() }
      if (step.status) {
        response.writeHead(step.status, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { code: step.status, message: 'qualification failure ' + step.status, status: 'INVALID_ARGUMENT' } }))
        return
      }
      const call = typeof step.call === 'function' ? step.call(contents) : step.call
      // agy declares a required `toolSummary` on MCP tools and removes it before the call.
      if (call?.name.startsWith('mcp_foxwarm_')) call.args = { toolSummary: 'Qualification step', ...call.args }
      part = call ? { functionCall: call } : { text: step.text }
    }
    const chunk = { candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 1234, candidatesTokenCount: 5, totalTokenCount: 1239 }, modelVersion: MODEL }
    const stream = /stream/.test(request.url)
    response.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' })
    response.end(stream ? 'data: ' + JSON.stringify(chunk) + '\n\n' : JSON.stringify(chunk))
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening')

const fixture = await createHostFixture('acp-agy', { env: {
  AGY_LLM_GATEWAY_URL: 'http://127.0.0.1:' + gateway.address().port,
  AGY_LLM_GATEWAY_API_KEY: 'qualification-gateway-key',
} })
try {
  const config = join(fixture.data, 'state/config.yaml')
  await writeFile(config, (await readFile(config, 'utf8')) + `acpRuntimes:\n  agy:\n    profile: antigravity\n    executable: ${JSON.stringify(agy)}\n`)
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
  await mkdir(join(fixture.data, 'agents/main/memory'), { recursive: true })
  await writeFile(join(fixture.data, 'agents/main/memory/QUALIFY.md'), 'AGY-APPEND-MARKER\n')
  await fixture.start()
  const setup = await fixture.api('GET', '/api/setup/status')
  const capability = setup.body.capabilities?.acpRuntimes?.find(runtime => runtime.name === 'agy')
  assert.equal(capability?.available, true, JSON.stringify(setup.body.capabilities))

  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'agy-qualify', runtime: 'agy' })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const route = '/api/sessions/' + encodeURIComponent(created.body.sessionId)
  const effect = join(fixture.work, 'agy-effect.txt'), outside = join(fixture.root, 'outside.txt')
  await writeFile(outside, 'outside the context directory')

  async function turn(key, script, text = 'AGY-QUALIFY:' + key) {
    steps.set(key, script)
    const before = requests.length
    assert.equal((await fixture.api('POST', route + '/message', { text })).status, 202)
    const state = await until(async () => {
      if (failures.length) throw new Error(failures.join('\n'))
      const result = (await fixture.api('GET', route + '/history')).body
      return !result.session.busy && result.session.externalRuntime?.status !== 'running' && requests.length > before && result
    }, key, 90000)
    return { state, requests: requests.slice(before) }
  }
  const summary = 'Qualification step'
  const responsesOf = bodies => bodies.flatMap(body => (body.contents || []).flatMap(content => (content.parts || []).filter(item => item.functionResponse).map(item => item.functionResponse)))

  const first = await turn('one', [
    { call: { name: 'read_file', args: { Path: outside } } },
    { call: { name: 'manage_task', args: { Action: 'list' } } },
    { call: { name: 'mcp_foxwarm_write', args: { filePath: effect, content: 'AGY-EFFECT' } } },
    { call: { name: 'mcp_foxwarm_edit', args: { filePath: effect, edits: [{ oldText: 'AGY-EFFECT', newText: 'AGY-EDITED' }] } } },
    { call: { name: 'mcp_foxwarm_ctl', args: { command: 'tool search @query --limit 1', values: { query: 'write' }, summary } } },
    { text: 'AGY-DONE-one' },
  ])
  // Declared tools: Foxwarm's, plus agy controls that the guard hook denies. No natives, no lazy MCP.
  const declared = first.requests[0].tools.flatMap(tool => tool.functionDeclarations || []).map(tool => tool.name)
  const natives = declared.filter(name => !name.startsWith('mcp_foxwarm_') && !['list_resources', 'read_resource', 'manage_task', 'read_file'].includes(name))
  assert.deepEqual(natives, [], 'native tools declared: ' + declared.join(' '))
  for (const name of ['mcp_foxwarm_ctl', 'mcp_foxwarm_write', 'mcp_foxwarm_edit', 'mcp_foxwarm_read', 'read_file']) assert(declared.includes(name), name + ' declared: ' + declared.join(' '))
  const toolBytes = JSON.stringify(first.requests[0].tools).length
  const instruction = (first.requests[0].systemInstruction?.parts || []).map(item => item.text || '').join('')
  assert(instruction.includes('AGY-APPEND-MARKER'), 'instruction snapshot appended')
  const responses = responsesOf(first.requests)
  const result = name => JSON.stringify(responses.find(item => item.name === name)?.response)
  assert.match(result('read_file'), /denied by pre-tool hook/, 'read_file outside offloaded media is denied')
  assert.match(result('manage_task'), /denied by pre-tool hook/, 'hook denies agy controls')
  assert.equal(await readFile(effect, 'utf8').catch(() => 'missing: ' + result('mcp_foxwarm_write')), 'AGY-EDITED', 'Foxwarm write and edit took effect once')
  assert(!/error/i.test(result('mcp_foxwarm_ctl') || 'missing'), 'ctl with values: ' + result('mcp_foxwarm_ctl'))
  assert(JSON.stringify(first.state.messages).includes('AGY-DONE-one'))
  assert.equal(first.state.session.externalRuntime?.status, 'complete', JSON.stringify(first.state.session))

  // A new process resumes the context with a new credential and still declares the tools.
  const second = await turn('two', [
    { call: { name: 'mcp_foxwarm_read', args: { filePath: effect } } },
    { text: 'AGY-DONE-two' },
  ])
  assert(JSON.stringify(responsesOf(second.requests)).includes('AGY-EDITED'), 'resumed read')
  assert(second.requests[0].contents.some(content => (content.parts || []).some(item => /AGY-QUALIFY:one/.test(item.text || ''))), 'resumed history')
  assert.equal(second.state.session.externalRuntime?.status, 'complete')

  // An image result over agy's 10 KiB inline limit is offloaded; the admitted read_file of that
  // exact file attaches it to the model's next request.
  const picture = join(fixture.work, 'agy-picture.png')
  await writeFile(picture, noisePng(160, 160))
  const offloaded = contents => /file:\/\/(\/[^\]\s"\\]*\/media_\d+\.\w+)/.exec(JSON.stringify(contents))?.[1]
  const image = await turn('image', [
    { call: { name: 'mcp_foxwarm_read', args: { filePath: picture } } },
    { call: contents => ({ name: 'read_file', args: { Path: offloaded(contents) || 'no offloaded path' } }) },
    { text: 'AGY-DONE-image' },
  ])
  assert.match(JSON.stringify(responsesOf(image.requests.slice(-1)).findLast(item => item.name === 'mcp_foxwarm_read')), /Resource offloaded/, 'large image offloaded')
  const viewed = image.requests.at(-1).contents.flatMap(content => content.parts || []).findLast(item => item.functionResponse?.name === 'read_file')?.functionResponse
  const inline = viewed?.parts?.find(item => item.inlineData)?.inlineData
  assert(inline && Buffer.from(inline.data, 'base64').length > 10240, 'read_file attached the image: ' + JSON.stringify(viewed).slice(0, 400))
  assert.equal(image.state.session.externalRuntime?.status, 'complete', JSON.stringify(image.state.session))

  // Input sent while a turn runs reaches the model in the next Foxwarm tool result and opens no
  // further turn. agy writes a result whose text exceeds 10,240 bytes to a file and shows the model
  // only a preview, so input waits for a call whose result stays below that. The admitted
  // read_file of that file shows the middle the preview left out.
  const small = join(fixture.work, 'agy-small.txt'), large = join(fixture.work, 'agy-large.txt')
  await writeFile(small, 'AGY-SMALL-RESULT\n')
  await writeFile(large, Array.from({ length: 300 }, (_, line) => 'AGY-LARGE-' + String(line).padStart(4, '0') + ' ' + 'x'.repeat(84)).join('\n'))
  const send = text => async () => assert.equal((await fixture.api('POST', route + '/message', { text })).status, 202)
  const offloadedText = contents => /file:\/\/(\/[^\s"\\]*\/output\.txt)/.exec(JSON.stringify(contents))?.[1]
  const steered = await turn('steer', [
    { before: send('AGY-STEER-ONE'), call: { name: 'mcp_foxwarm_read', args: { filePath: small } } },
    { before: send('AGY-STEER-TWO'), call: { name: 'mcp_foxwarm_read', args: { filePath: large } } },
    { call: contents => ({ name: 'read_file', args: { Path: offloadedText(contents) || 'no offloaded path', StartLine: 140, EndLine: 160 } }) },
    { call: { name: 'mcp_foxwarm_read', args: { filePath: small } } },
    { text: 'AGY-DONE-steer' },
  ])
  const middle = JSON.stringify(responsesOf(steered.requests.slice(-1)).findLast(item => item.name === 'read_file'))
  assert(middle.includes('AGY-LARGE-0150') && !/denied/.test(middle), 'read_file of the offloaded text: ' + middle.slice(0, 600))
  const reads = responsesOf(steered.requests.slice(-1)).filter(item => item.name === 'mcp_foxwarm_read').slice(-3).map(item => JSON.stringify(item))
  assert(reads[0].includes('AGY-SMALL-RESULT') && reads[0].includes('AGY-STEER-ONE'), 'input after a small result: ' + reads[0].slice(0, 800))
  assert(/truncated due to being too long/.test(reads[1]) && !reads[1].includes('AGY-STEER-TWO'), 'input kept out of an offloaded result: ' + reads[1].slice(-800))
  assert(reads[2].includes('AGY-SMALL-RESULT') && reads[2].includes('AGY-STEER-TWO'), 'input after the offloaded result: ' + reads[2].slice(0, 800))
  const steeredText = JSON.stringify(steered.state.messages)
  for (const marker of ['AGY-STEER-ONE', 'AGY-STEER-TWO']) assert.equal(steeredText.split(marker).length, 2, marker + ' recorded once')
  assert(steeredText.indexOf('AGY-STEER-TWO') < steeredText.indexOf('AGY-DONE-steer') && !steeredText.includes('AGY-UNSCRIPTED'), 'no further turn')
  assert.equal(steered.state.session.externalRuntime?.status, 'complete')

  // A leading slash reaches the model as text instead of expanding an agy command.
  const slash = await turn('three', [{ text: 'AGY-DONE-three' }], '/learn AGY-QUALIFY:three')
  const lastUser = JSON.stringify(slash.requests[0].contents.filter(content => content.role === 'user' && JSON.stringify(content).includes('AGY-QUALIFY:three')).at(-1))
  assert(lastUser.includes('/learn AGY-QUALIFY:three'), 'slash text kept: ' + lastUser.slice(0, 400))
  assert.equal(slash.state.session.externalRuntime?.status, 'complete')

  // A model selection must reach the gateway even after a second process has resumed.
  const options = first.state.session.externalRuntime.configOptions
  assert(options.model.options.some(choice => choice.value === alternate), JSON.stringify(options))
  assert.equal(options.mode, undefined)
  const picked = await fixture.api('POST', route + '/acp-model', { model: alternate })
  assert.equal(picked.status, 200, JSON.stringify(picked.body))
  assert.equal(picked.body.session.externalRuntime.pendingModel, true)
  for (const marker of ['switch', 'reapply']) {
    const changed = await turn(marker, [{ text: 'AGY-DONE-' + marker }])
    assert.equal(changed.state.session.externalRuntime.model, alternate)
    assert(modelRequests.at(-1).includes('/models/' + alternate + ':'), modelRequests.at(-1))
    const last = changed.state.session.externalRuntime.lastResult
    assert(last.contextSize > 0 && last.contextUsed > 0)
    assert.equal(last.usage.outputTokens, 5)
  }

  // A model error becomes a failed turn: interrupted, with the error reported.
  const failed = await turn('four', [{ status: 400 }])
  assert.equal(failed.state.session.externalRuntime?.status, 'interrupted', JSON.stringify(failed.state.session))
  assert(JSON.stringify(failed.state.messages).includes('reported a failed turn'), 'failed turn reported')
  console.log(JSON.stringify({ agy: version, declared: declared.length, toolSourceBytes: toolBytes, imageBytes: Buffer.from(inline.data, 'base64').length, agentVersion: first.state.session.externalRuntime?.agentVersion }))
  await fixture.stop()
  console.log('agy ' + version + ' qualified')
} catch (error) {
  await fixture.retainDiagnostics()
  throw error
} finally {
  await fixture.cleanup()
  gateway.close()
}
