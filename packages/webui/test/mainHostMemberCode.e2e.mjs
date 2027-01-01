// Browser, Main and a real CLI Node. Every work request names both the Session and its current Node.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { WebSocket } from 'ws'
import { codeChromeArgs, createHostFixture, until } from './mainHostFixture.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const host = await createHostFixture('member-code', { chromeArgs: codeChromeArgs }), shots = screenshotDir(import.meta.url)
const directory = join(host.root, 'project'), nodeId = 'studio', agentId = 'design'
const worker = JSON.parse(await readFile('skills/agent-management/references/memory-templates/restricted-worker.rules.json', 'utf8'))
const exec = { source: 'node', name: 'exec' }
const conditional = { tool: exec, args: { command: 'pwd' }, action: 'deny' }
const member = { role: 'member', agents: [agentId], sessions: ['review'] }
const identity = (id, webui) => ({ token: 'synthetic-' + id, surfaces: { webui } })
function config(granted = true) {
  const provider = resolve('dotnet/Foxwarm.Tests/Tools/Fixtures/node-provider-services.py')
  return { bot: { httpPort: host.port }, nodeProviders: {
    fixture: { type: 'executable', command: 'python3', args: [provider, join(host.root, 'provider')] },
  }, access: { identities: {
    sam: identity('sam', granted ? member : { sessions: ['review'] }),
    pat: identity('pat', member), guest: identity('guest', { sessions: [agentId + '/*'] }),
  } } }
}
const request = (who, path, method = 'GET', body) => fetch(host.origin + path, {
  method, headers: { authorization: 'Bearer synthetic-' + who, 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
async function ok(promise, expected = 200) {
  const res = await promise, body = typeof res.json === 'function' ? await res.text() : JSON.stringify(res.body)
  assert.equal(res.status, expected, `${res.url || 'Main'}: ${body.slice(0, 400)}`)
  return body && JSON.parse(body)
}
const setRules = rules => ok(host.api('PUT', '/api/agents/' + agentId, { rules }))
const sockets = []
function attach(who, stream) {
  const socket = new WebSocket(host.origin.replace('http:', 'ws:') + stream, { headers: { authorization: 'Bearer synthetic-' + who } })
  sockets.push(socket)
  return socket
}
let peer, peerOutput = ''
try {
  await mkdir(directory)
  if (shots) await mkdir(shots, { recursive: true })
  execFileSync('git', ['init', '-q', directory])
  await writeFile(join(directory, 'notes.md'), '# Launch plan\n')
  await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify(config()))
  await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: host.origin, models: ['local'] } } }))
  await host.start()
  const { authToken } = await ok(host.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: host.origin, nodeId }))
  peer = spawn(process.execPath, [resolve('packages/cli-node/dist/client.js'), '--host', host.origin, '--id', nodeId, '--auth-token', authToken,
    '--credentials-file', join(host.root, 'peer-credentials.json'), '--no-local-trigger'], { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: host.root, FOXWARM_DATA_DIR: join(host.root, 'peer-data'), FOXWARM_AGENTS_DIR: join(host.root, 'peer-agents') } })
  for (const output of [peer.stdout, peer.stderr]) output.on('data', chunk => { peerOutput = (peerOutput + chunk).slice(-1000) })
  const connected = () => until(async () => (await host.api('GET', '/api/nodes')).body.nodes.some(node => node.id === nodeId && node.online), 'CLI Node', 20000)
  await connected()
  await ok(host.api('POST', '/api/agents', { agentId, defaultNode: nodeId, rules: worker }), 201)
  await ok(host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'review' }))
  const { sessionId } = await ok(request('sam', '/api/sessions', 'POST', { agentId }))
  const route = `/api/sessions/${encodeURIComponent(sessionId)}`
  const scope = '?' + new URLSearchParams({ sessionId, nodeId }), terminals = '/api/terminals'
  const file = '/api/vscode-web/fs/read-file' + scope + '&path=' + encodeURIComponent(join(directory, 'notes.md'))
  const git = '/api/vscode-web/git/status' + scope + '&workspace=' + encodeURIComponent(directory)
  const access = () => ok(request('sam', route + '/node-access'))
  const create = () => ok(request('sam', terminals + scope, 'POST', { nodeId }))
  const opened = async stream => {
    const socket = attach('sam', stream), frames = []
    socket.on('message', data => frames.push(JSON.parse(data)))
    await once(socket, 'open')
    socket.send(JSON.stringify({ type: 'input', data: 'printf "MEMBER-%s\\n" READY\r' }))
    await until(() => frames.some(f => f.data?.includes('MEMBER-READY')), 'PTY output')
    return socket
  }
  const disconnected = socket => until(() => socket.readyState === WebSocket.CLOSED, 'revocation', 8000)
  const denied = async () => {
    assert.equal((await access()).code, false)
    for (const path of ['/vscode-web' + scope, terminals + scope, file, git]) await ok(request('sam', path), 403)
  }
  assert.equal((await access()).cwd, '/') // CLI Node without a declared default, as in the administrator menu.
  await ok(host.api('POST', route + '/cwd', { cwd: directory }))
  assert.deepEqual(await access(), { nodeId, cwd: directory, code: true, terminal: true })
  assert.equal(await (await request('sam', file)).text(), '# Launch plan\n')
  assert.match(JSON.stringify(await ok(request('sam', git))), /notes.md/)
  for (const path of ['/vscode-web' + scope, terminals + scope, file, git]) {
    await ok(request('guest', path), 403)
    await ok(request('sam', path.replace(encodeURIComponent(sessionId), 'review')), 403)
    await ok(request('sam', path.replace(scope, '?nodeId=studio')), 403)
    await ok(request('sam', path.replace('nodeId=studio', 'nodeId=master')), 403)
  }
  await ok(request('sam', file + '&agentFiles=design'), 403)
  await ok(request('sam', terminals + scope, 'POST', { nodeId: 'master' }), 403)
  const { terminal, streamPath } = await create(), id = encodeURIComponent(terminal.id)
  assert.equal((await ok(request('sam', terminals + scope))).terminals[0].id, terminal.id)
  assert.deepEqual((await ok(request('pat', terminals + scope))).terminals, [])
  assert.deepEqual((await ok(host.api('GET', terminals))).terminals, [])
  for (const method of ['GET', 'DELETE']) await ok(request('pat', terminals + '/' + id + scope, method), 404)
  const other = attach('pat', streamPath)
  await assert.rejects(once(other, 'open'), /404/)
  let socket = await opened(streamPath)
  const move = nodeId => ok(host.api('POST', route + '/node', { nodeId }))
  await move('master'); await disconnected(socket); await denied()
  await move('fixture/svc') // The fixed services alone don't let this Agent run commands.
  assert.equal((await access()).terminal, false)
  await ok(request('sam', terminals + '?' + new URLSearchParams({ sessionId, nodeId: 'fixture/svc' })), 403)
  await move(nodeId)
  await ok(host.api('POST', route + '/cwd', { cwd: directory }))
  // The CLI Node keeps detached terminals across a Main restart. Rebuilding the
  // registry from its list must preserve ownership before any client reattaches.
  await host.stop()
  const ownersFile = join(host.data, 'state/terminal-owners.json')
  const owners = JSON.parse(await readFile(ownersFile, 'utf8'))
  // A second descriptor was persisted but that shell exited while Main was offline.
  await writeFile(ownersFile, JSON.stringify({ ...owners, ended: owners[terminal.id] }))
  await host.start()
  await connected()
  assert.deepEqual((await ok(host.api('GET', terminals))).terminals, [])
  assert.deepEqual(JSON.parse(await readFile(ownersFile, 'utf8')), owners)
  await ok(request('pat', terminals + '/' + id + scope), 404)
  socket = await opened(streamPath)
  // Kestrel sends Continue when Code begins reading this authorized file body.
  // Leave it pending to check that tightening rules also aborts live HTTP work.
  const write = httpRequest(host.origin + file.replace('/read-file?', '/write-file?') + '&overwrite=true', {
    method: 'PUT', headers: { authorization: 'Bearer synthetic-sam', expect: '100-continue', 'content-length': '10' },
  })
  try {
    await once(write, 'continue', { signal: AbortSignal.timeout(8000) })
    const aborted = once(write, 'error', { signal: AbortSignal.timeout(8000) })
    await setRules([conditional, ...worker])
    assert.equal((await aborted)[0].code, 'ECONNRESET')
    await disconnected(socket); await denied()
  } finally { write.destroy() }
  await setRules([{ tool: exec, action: 'ask' }, ...worker]); await denied()
  await setRules([{ ...conditional, action: 'allow' }, { action: 'deny' }]); await denied()
  await setRules(worker)
  const install = async rules => {
    const { revision } = await ok(host.api('GET', '/api/setup/authorization'))
    await ok(host.api('POST', '/api/setup/authorization', { yaml: JSON.stringify({ version: 1, rules }), revision }))
  }
  socket = await opened(streamPath)
  await install([{ op: 'env.exec', path: { within: '/project' }, action: 'deny' }]); await disconnected(socket); await denied()
  await install([])
  await browserTest(sessionId)
  socket = await opened(streamPath)
  await ok(host.api('POST', '/api/setup/config', { yaml: JSON.stringify(config(false)) }))
  await disconnected(socket)
  await ok(request('sam', terminals + scope), 403)
  await ok(host.api('POST', '/api/setup/config', { yaml: JSON.stringify(config()) }))
  await ok(request('sam', terminals + '/' + id + scope, 'DELETE'))
  await host.stop()
} catch (error) {
  console.error(host.output.slice(-1400), peerOutput)
  throw error
} finally {
  for (const socket of sockets) socket.terminate()
  if (peer?.exitCode === null) { const done = once(peer, 'exit'); peer.kill(); await done }
  await host.cleanup()
}

async function browserTest(id) {
  const page = await host.openApp('synthetic-sam'), failed = []
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/review/node-access')) failed.push(request.url())
  })
  page.on('response', response => {
    if (/\/(?:vscode-web|terminals)\b/.test(new URL(response.url()).pathname)
      && ([401, 403].includes(response.status()) || response.status() >= 500)) failed.push(response.status() + ' ' + response.url())
  })
  const node = `[data-chat-session-id="${id}"] [data-session-header-node="${nodeId}"]`
  const show = async (locale, mobile, allowed) => {
    await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1440, height: 900 })
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: mobile ? 'dark' : 'light' }])
    await page.evaluate(locale => localStorage.setItem('foxwarm_locale_v1', locale), locale)
    const decision = page.waitForResponse(res => res.url().endsWith('/node-access'))
    await page.reload(); await waitForWebUiReady(page)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
    assert.equal((await (await decision).json()).code, allowed)
    const menu = await catalog('sessionMenu', locale), chat = await catalog('chat', locale)
    await page.waitForSelector('[data-session-list-loading]', { hidden: true })
    await page.waitForFunction(text => !document.body.innerText.includes(text), {}, chat.text('chat.history.loading'))
    if (mobile) {
      await (await page.waitForSelector(`[data-chat-session-id="${id}"] button[aria-label="${menu.text('sessionMenu.open')}"]`, { visible: true })).click()
      await page.waitForSelector('[data-session-ui-settings-menu]', { visible: true })
      if (allowed) await page.waitForSelector('[data-session-action="code"]', { visible: true })
      assert.equal(!!(await page.$('[data-session-action="terminal"]')), allowed)
    } else if (allowed) {
      await (await page.waitForSelector(node + '[aria-haspopup]', { visible: true })).click()
      await page.waitForSelector('[data-context-menu-key="code"]', { visible: true })
      await page.waitForSelector('[data-context-menu-key="terminal"]', { visible: true })
    } else await page.waitForSelector(node + ':not([aria-haspopup])', { visible: true })
    if (shots) {
      await page.evaluate(async () => { await document.fonts.ready; await Promise.allSettled(document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished)) })
      await page.screenshot({ captureBeyondViewport: false, path: join(shots, `${allowed ? 'entry' : 'restricted'}-${mobile ? 'mobile' : 'desktop'}-${locale}.png`) })
    }
  }
  for (const allowed of [false, true]) {
    await setRules(allowed ? worker : [conditional, ...worker])
    for (const locale of shots ? ['zh-CN', 'en'] : ['en']) {
      await show(locale, true, allowed)
      await show(locale, false, allowed)
    }
  }
  await page.keyboard.press('Escape')
  await page.evaluate(() => window.foxwarmTest.switchToSession('review'))
  await page.waitForSelector('[data-chat-session-id="review"]', { visible: true })
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await (await page.waitForSelector(node + '[aria-haspopup]', { visible: true })).click()
  await page.waitForSelector('[data-context-menu-key="terminal"]', { visible: true })
  const created = page.waitForResponse(res => res.request().method() === 'POST' && res.url().includes('/api/terminals?'))
  await page.click('[data-context-menu-key="terminal"]')
  const response = await created
  assert.equal(response.status(), 200)
  assert.equal(new URL(response.url()).searchParams.get('sessionId'), id)
  await page.waitForSelector('.xterm-screen', { visible: true })
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await (await page.waitForSelector(node + '[aria-haspopup]', { visible: true })).click()
  await (await page.waitForSelector('[data-context-menu-key="code"]', { visible: true })).click()
  const frame = await until(() => page.frames().find(f => f.url().includes('/vscode-web/?')), 'Code iframe')
  try {
    await frame.waitForSelector('.monaco-workbench', { timeout: 30000 })
    await frame.waitForFunction(() => document.body.innerText.includes('notes.md'), { timeout: 40000 })
  } catch (error) { console.error(failed, await frame.evaluate(() => document.body.innerText.slice(0, 800))); throw error }
  const other = join(host.root, 'second project')
  await mkdir(other)
  await writeFile(join(other, 'outline.md'), '# Outline\n')
  await frame.click('.monaco-workbench')
  await page.keyboard.press('F1')
  const input = '.quick-input-widget input'
  await frame.waitForSelector(input, { visible: true })
  await frame.type(input, 'Foxwarm: Add Folder...')
  await frame.waitForFunction(() => document.querySelector('.quick-input-list .monaco-list-row.focused')?.textContent.includes('Foxwarm: Add Folder...'))
  await page.keyboard.press('Enter')
  const report = async error => {
    console.error(frame.url(), failed, await frame.evaluate(() => ({ text: document.body.innerText.slice(-1200), input: document.activeElement?.value })))
    throw error
  }
  await frame.waitForFunction(() => document.activeElement?.value?.startsWith('/'), { timeout: 7000 }).catch(report)
  await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control')
  await page.keyboard.type(other)
  await page.keyboard.press('Enter')
  await frame.waitForFunction(() => document.body.innerText.includes('outline.md'), { timeout: 20000 }).catch(report)
  assert.equal(new URL(frame.url()).searchParams.get('sessionId'), id)
  assert.deepEqual(failed, [])
  await setRules([conditional, ...worker])
  const denied = await frame.goto(frame.url())
  assert.equal(denied.status(), 403)
  assert.match(denied.headers()['content-type'], /text\/html/)
  assert.equal(await frame.$eval('h1', node => node.innerText), 'Access expired')
  await setRules(worker)
}
