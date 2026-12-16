// The original App on an owned file-mode Main with its real Agent transfer routes: Setup ›
// Agent transfers exports an Agent (Migrate and Backup), the browser downloads the package to disk
// byte for byte, ranged reads resume it, a running Session makes the export busy, an expired
// export is retried, and Discard and Unfreeze work. A frozen Agent shows its state in Setup,
// System › Agents, the session list, New session, the chat composer and Simple mode. A Backup the
// browser downloaded converts with `foxwarm agent convert` into a new installation that boots with
// the Agent's Sessions and history.
// AGENT_TRANSFERS_SCREENSHOT_DIR=<dir> writes screenshots of those surfaces in English and Chinese.
import test, { after, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { catalog } from './i18nCatalog.mjs'
import { responsesHistory } from './ctlModelCalls.mjs'
import { chooseSelectOption, readSelectOptions } from './selectDriver.mjs'

const host = await createHostFixture('agent-transfers', { env: {} })
const screenshots = process.env.AGENT_TRANSFERS_SCREENSHOT_DIR
const en = await catalog('agentTransfers'), zh = await catalog('agentTransfers', 'zh-CN')
const simpleEn = await catalog('simple'), simpleZh = await catalog('simple', 'zh-CN')
const sidebar = { en: await catalog('sidebar'), 'zh-CN': await catalog('sidebar', 'zh-CN') }
const agentCreation = { en: await catalog('agentCreation'), 'zh-CN': await catalog('agentCreation', 'zh-CN') }
const chatCatalog = await catalog('chat')
const downloads = join(host.root, 'downloads')

// The model: echoes the message's marker word (M-…); a message with M-hold waits for release().
let holding = null, releaseHold = () => {}
const provider = createServer(async (request, response) => {
  let raw = ''
  for await (const chunk of request) raw += chunk
  const users = responsesHistory(JSON.parse(raw)).filter(item => item.role === 'user')
  const text = JSON.stringify(users.at(-1) ?? '')
  const marker = /M-[a-z0-9-]+/.exec(text)?.[0] ?? 'none'
  if (marker === 'M-hold') {
    const released = new Promise(resolve => { releaseHold = resolve })
    holding?.resolve()
    await released
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Echo ${marker}` }] }]
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'r-' + marker, output, usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n\n')
})
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} }, sessionAutoTitle: false, vector: false }))
await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${provider.address().port}`, apiKey: 'fixture', models: ['wire'], contextLimit: 100000 } } }))

let page
const errors = []
const completed = new Map()

async function shoot(name) {
  if (!screenshots) return
  await mkdir(screenshots, { recursive: true })
  // Setup scrolls inside its panel, so the viewport grows by the panel's overflow for the shot.
  const viewport = page.viewport()
  const extra = await page.evaluate(() => {
    const panel = document.querySelector('[data-setup-section="transfers"]:not([hidden])')
    return panel ? panel.scrollHeight - panel.clientHeight : 0
  })
  if (extra > 0) await page.setViewport({ ...viewport, height: viewport.height + extra })
  await sleep(250)
  await page.screenshot({ path: join(screenshots, name + '.png'), captureBeyondViewport: false })
  if (extra > 0) await page.setViewport(viewport)
}
async function setLocale(locale) {
  await page.evaluate(value => value ? localStorage.setItem('foxwarm_locale_v1', value) : localStorage.removeItem('foxwarm_locale_v1'), locale)
  await page.reload({ waitUntil: 'networkidle0' })
}
const confirmNext = accept => new Promise(resolve => page.once('dialog', dialog => { resolve(dialog.message()); void (accept ? dialog.accept() : dialog.dismiss()) }))
const text = selector => page.$eval(selector, element => element.textContent)
const waitState = (state, timeout = 30000) => page.waitForSelector(`[data-transfer-job] [data-transfer-state="${state}"]`, { timeout })
const frozenOnServer = async agent => !!(await host.api('GET', '/api/agents')).body.agents.find(entry => entry.id === agent)?.frozenForTransfer
const latestJob = async () => (await host.api('GET', '/api/agent-transfers')).body.jobs[0]

async function openTransfers() {
  await page.evaluate(() => { location.hash = 'setup' })
  await page.waitForSelector('[data-setup-tab="transfers"]')
  await page.click('[data-setup-tab="transfers"]')
  await page.waitForSelector('#agent-transfer-export-agent')
}
async function startExport(agent, mode) {
  await chooseSelectOption(page, '#agent-transfer-export-agent', agent)
  await page.click(`[data-transfer-mode="${mode}"] input`)
  await page.waitForFunction(() => !document.querySelector('[data-transfer-export-submit]').disabled)
  await page.click('[data-transfer-export-submit]')
}
/** Discards the shown transfer, which frees the single transfer slot. */
async function discard() {
  const question = confirmNext(true)
  await page.click('[data-transfer-discard]')
  // Ready files ask first; a failed or expired export is discarded at once.
  await Promise.race([question, sleep(1000)])
  await until(async () => (await host.api('GET', '/api/agent-transfers')).body.occupiedJobId == null, 'transfer slot freed')
  // The page offers Export again (the form may have been reset by a visit elsewhere).
  await chooseSelectOption(page, '#agent-transfer-export-agent', 'evals')
  await page.waitForFunction(() => !document.querySelector('[data-transfer-export-submit]')?.disabled)
}
/** Clicks Download and returns the path of the file the browser saved. */
async function downloadFile() {
  const before = new Set(completed.keys())
  await page.click('[data-transfer-download]')
  const guid = await until(() => [...completed.keys()].find(key => !before.has(key)), 'download completed')
  return join(downloads, guid)
}
/** Clicks Download and returns the saved file's bytes. */
const download = async () => readFile(await downloadFile())
/** The package as the server stored it: its parts in order. */
async function storedPackage(job) {
  const folder = join(host.data, 'state/agent-transfers', job.id, String(job.attempt))
  const parts = (await readdir(folder)).filter(name => name.endsWith('.part')).sort((a, b) => parseInt(a) - parseInt(b))
  return Buffer.concat(await Promise.all(parts.map(name => readFile(join(folder, name)))))
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
async function openSession(id) {
  await page.evaluate(() => { location.hash = '' })
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForSelector(`[data-chat-session-id="${id}"] [data-composer-action]`)
}
async function sendFromComposer(id, message) {
  const root = `[data-chat-session-id="${id}"]`
  await page.click(`${root} [contenteditable="true"]`)
  await page.keyboard.type(message)
  await page.click(`${root} [data-composer-action="send"]`)
}

before(async () => {
  await host.start()
  const created = await host.api('POST', '/api/agents', { agentId: 'evals', displayName: 'Evaluations' })
  assert.equal(created.status, 201, JSON.stringify(created))
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'evals', sessionId: 'runner' })).status, 200)
  // Some history for the package.
  assert.equal((await host.api('POST', '/api/sessions/' + encodeURIComponent('evals/runner') + '/message', { text: 'M-first' })).status, 202)
  await until(async () => JSON.stringify((await host.api('GET', '/api/sessions/' + encodeURIComponent('evals/runner') + '/history')).body).includes('Echo M-first'), 'first reply')
  page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await mkdir(downloads, { recursive: true })
  const cdp = await page.browser().target().createCDPSession()
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloads, eventsEnabled: true })
  cdp.on('Browser.downloadProgress', event => { if (event.state === 'completed') completed.set(event.guid, true) })
  await page.setViewport({ width: 1280, height: 860 })
  await page.evaluate(() => localStorage.setItem('foxwarm_session_list_grouping_v1', 'agent'))
  await page.reload({ waitUntil: 'networkidle0' })
})
// Each test starts with a free transfer slot and no frozen Agent, even after an earlier failure.
beforeEach(async () => {
  if (!page) return
  const occupied = (await host.api('GET', '/api/agent-transfers')).body.occupiedJobId
  if (occupied) await host.api('DELETE', `/api/agent-transfers/${occupied}`)
  for (const agent of (await host.api('GET', '/api/agents')).body.agents) if (agent.frozenForTransfer) await host.api('POST', `/api/agents/${agent.id}/unfreeze`)
  await until(async () => (await host.api('GET', '/api/agent-transfers')).body.occupiedJobId == null, 'transfer slot free')
})
after(async () => {
  releaseHold()
  try { if (page) await host.stop() } finally { provider.close(); await host.cleanup() }
})

test('the server offers export only, and Setup shows the export form', async () => {
  assert.deepEqual((await host.api('GET', '/api/setup/status')).body.capabilities?.agentTransfers, { export: true, import: false, admissions: true })
  for (const locale of screenshots ? ['en', 'zh-CN'] : ['en']) {
    if (locale !== 'en') await setLocale(locale)
    await openTransfers()
    assert.equal(await text('[data-agent-transfers] h2'), (locale === 'en' ? en : zh).text('agentTransfers.title'))
    assert.equal(await text('[data-agent-transfers] h2 + p'), (locale === 'en' ? en : zh).text('agentTransfers.subtitle'))
    assert.ok((await readSelectOptions(page, '#agent-transfer-export-agent')).some(option => option.value === 'evals'))
    assert.equal(await page.$('[data-transfer-import]'), null)
    // The first screen as it opens, then the whole panel.
    if (screenshots) await page.screenshot({ path: join(screenshots, `app-real-open-desktop-${locale}.png`) })
    await shoot(`app-real-start-desktop-${locale}`)
  }
  if (screenshots) await setLocale(null)
  assert.deepEqual(errors, [])
})

test('Migrate: the downloaded file is the server package byte for byte, ranged reads resume it, and the freeze shows everywhere until Unfreeze', async () => {
  await openTransfers()
  await startExport('evals', 'migrate')
  await waitState('ready')
  await page.waitForSelector('[data-transfer-still-frozen]')
  const job = await latestJob()
  assert.equal(job.state, 'ready')
  assert.equal(await frozenOnServer('evals'), true, 'Migrate keeps the freeze')

  // The browser saves the file to disk; it is the stored package, whose digest the job names.
  const stored = await storedPackage(job)
  const saved = await download()
  assert.equal(saved.length, job.bytes)
  assert.ok(saved.equals(stored), 'downloaded bytes equal the stored package')
  assert.equal(sha256(saved), job.sha256)

  // An interrupted download resumes from where it stopped: the rest by Range, checked by If-Range.
  const url = `/api/agent-transfers/${job.id}/content`
  const half = Math.floor(job.bytes / 2)
  const ranged = await page.evaluate(async (url, half) => {
    const read = async response => [...new Uint8Array(await response.arrayBuffer())]
    const head = await fetch(url, { method: 'HEAD' })
    const first = await fetch(url, { headers: { Range: `bytes=0-${half - 1}` } })
    const etag = first.headers.get('etag')
    const firstBytes = await read(first)
    const rest = await fetch(url, { headers: { Range: `bytes=${half}-`, 'If-Range': etag } })
    const restBytes = await read(rest)
    // A package replaced since the first part arrived: the whole file again.
    const stale = await fetch(url, { headers: { Range: `bytes=${half}-`, 'If-Range': '"stale"' } })
    return {
      head: [head.status, head.headers.get('accept-ranges'), head.headers.get('content-length')],
      first: [first.status, first.headers.get('content-range')],
      rest: [rest.status, rest.headers.get('content-range')],
      stale: [stale.status, (await read(stale)).length],
      bytes: [...firstBytes, ...restBytes],
    }
  }, url, half)
  assert.deepEqual(ranged.head, [200, 'bytes', String(job.bytes)])
  assert.deepEqual(ranged.first, [206, `bytes 0-${half - 1}/${job.bytes}`])
  assert.deepEqual(ranged.rest, [206, `bytes ${half}-${job.bytes - 1}/${job.bytes}`])
  assert.deepEqual(ranged.stale, [200, job.bytes])
  assert.ok(Buffer.from(ranged.bytes).equals(stored), 'the two ranges make the whole package')
  // A new full download works too.
  assert.ok((await download()).equals(stored))

  // Setup lists the frozen Agent; the downloaded file still holds the slot until it is discarded or expires.
  await page.waitForSelector('[data-transfer-frozen-agent="evals"]')
  assert.equal(await text('[data-transfer-occupied="ready"]'), en.text('agentTransfers.occupiedReady'))
  await shoot('app-real-migrate-ready-desktop-en')
  if (screenshots) {
    await setLocale('zh-CN')
    await openTransfers()
    await page.waitForSelector('[data-transfer-download]')
    assert.equal(await text('[data-transfer-occupied="ready"]'), zh.text('agentTransfers.occupiedReady'))
    await shoot('app-real-migrate-ready-desktop-zh-CN')
    await setLocale(null)
  }
  // System › Agents.
  await page.evaluate(() => { location.hash = 'agents' })
  await page.waitForSelector('[data-system-tab="agents"]')
  await page.click('[data-system-tab="agents"]')
  await page.waitForSelector('[data-architecture-agent-id="evals"] [data-agent-frozen]')
  // The session list, New session and the chat composer.
  await openSession('evals/runner')
  await page.waitForSelector('[data-session-group="evals"] [data-session-group-frozen]')
  assert.equal(await page.$('[data-session-group="main"] [data-session-group-frozen]'), null)
  for (const locale of screenshots ? ['en', 'zh-CN'] : ['en']) {
    if (locale !== 'en') { await setLocale(locale); await openSession('evals/runner') }
    await page.waitForSelector('[data-chat-session-id="evals/runner"] [data-composer-frozen]')
    assert.equal(await text('[data-composer-frozen] span'), agentCreation[locale].text('agentCreation.frozen'))
    assert.equal(await page.$eval('[data-chat-session-id="evals/runner"] [data-composer-action="send"]', button => button.disabled), true)
    assert.equal(await page.$eval('[data-chat-session-id="evals/runner"] [contenteditable]', editor => editor.getAttribute('contenteditable')), 'false')
    await shoot(`app-chat-frozen-desktop-${locale}`)

    await page.click(`.foxwarm-sidebar-frame button[aria-haspopup="dialog"][aria-label="${sidebar[locale].text('sidebar.newSession')}"]`)
    await page.click('[data-creation-agent="evals"]')
    await page.waitForSelector('[data-creation-agent-frozen-notice]')
    assert.ok((await text('[data-creation-agent-frozen-notice]')).includes(agentCreation[locale].text('agentCreation.frozen')))
    assert.equal(await page.$eval('form[role="dialog"] button[type="submit"]', button => button.disabled), true)
    await shoot(`app-new-session-frozen-desktop-${locale}`)
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-creation-agent-frozen-notice]'))

    const header = await page.$('[data-session-group="evals"] [data-session-section-header]')
    const box = await header.boundingBox()
    await page.mouse.click(box.x + 20, box.y + box.height / 2, { button: 'right' })
    await page.waitForSelector('[data-context-menu-key="unfreeze"]')
    assert.equal(await page.$eval('[data-context-menu-key="new-session"]', button => button.disabled), true)
    assert.equal(await text('[data-context-menu-note]'), agentCreation[locale].text('agentCreation.frozen'))
    await shoot(`app-session-group-frozen-desktop-${locale}`)
    await page.keyboard.press('Escape')
  }
  if (screenshots) await setLocale(null)

  // Unfreeze from the composer: the server releases the Agent, and every surface follows.
  await openSession('evals/runner')
  const question = confirmNext(true)
  await page.click('[data-composer-frozen] [data-frozen-agent-unfreeze="evals"]')
  assert.equal(await question, en.text('agentTransfers.unfreezeConfirm', { agent: 'evals' }))
  await page.waitForFunction(() => !document.querySelector('[data-composer-frozen]'))
  assert.equal(await frozenOnServer('evals'), false)
  await page.waitForFunction(() => !document.querySelector('[data-session-group="evals"] [data-session-group-frozen]'))

  // Discard asks first and frees the slot; the file is gone.
  await openTransfers()
  await page.waitForSelector('[data-transfer-download]')
  await discard()
  assert.equal((await latestJob()).state, 'cancelled')
  assert.equal((await host.api('GET', url)).status, 409)
  assert.deepEqual(errors, [])
})

test('Backup releases the freeze on its own, and the Agent\'s Sessions start work again', async () => {
  await openTransfers()
  await startExport('evals', 'backup')
  await waitState('ready')
  assert.equal(await frozenOnServer('evals'), false, 'Backup unfreezes once the package is ready')
  assert.equal(await page.$('[data-transfer-still-frozen]'), null)
  const job = await latestJob()
  assert.ok((await download()).equals(await storedPackage(job)))

  await openSession('evals/runner')
  assert.equal(await page.$('[data-composer-frozen]'), null)
  await sendFromComposer('evals/runner', 'M-after-backup')
  await page.waitForFunction(() => document.querySelector('[data-chat-session-id="evals/runner"]')?.textContent.includes('Echo M-after-backup'), { timeout: 20000 })

  await openTransfers()
  await page.waitForSelector('[data-transfer-download]')
  await discard()
  assert.deepEqual(errors, [])
})

test('a Backup the browser downloaded converts into a new installation that boots with the Agent\'s Sessions and history', async () => {
  await openTransfers()
  await startExport('evals', 'backup')
  await waitState('ready')
  const file = await downloadFile()
  const converted = await createHostFixture('agent-transfer-converted')
  try {
    // The converter publishes a new directory, so the fixture's own data directory makes way for it.
    await rm(converted.data, { recursive: true, force: true })
    const native = process.env.FOXWARM_TEST_MAIN_EXECUTABLE
    const [command, prefix] = native ? [native, []] : [join(process.env.DOTNET_ROOT, 'dotnet'), [resolve('dotnet/Foxwarm/bin/Debug/net10.0/Foxwarm.dll')]]
    const { stdout } = await promisify(execFile)(command, [...prefix, 'agent', 'convert', '--input', file, '--out', converted.data])
    assert.match(stdout, /Converted Agent evals\./)
    // The converter leaves config and token to the installer; this installation listens on the fixture's port.
    await writeFile(join(converted.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: converted.port }, channels: { webui: {} }, sessionAutoTitle: false, vector: false }))
    await writeFile(join(converted.data, 'state/token'), converted.token)
    await converted.start()
    const agents = (await converted.api('GET', '/api/agents')).body.agents
    assert.deepEqual(agents.find(agent => agent.id === 'evals')?.frozenForTransfer, false)
    assert.equal(agents.find(agent => agent.id === 'evals')?.displayName, 'Evaluations')
    const sessions = (await converted.api('GET', '/api/sessions')).body.sessions.map(session => session.id)
    assert.ok(sessions.includes('evals/runner'), JSON.stringify(sessions))
    const history = JSON.stringify((await converted.api('GET', '/api/sessions/' + encodeURIComponent('evals/runner') + '/history')).body)
    assert.ok(history.includes('M-first') && history.includes('Echo M-first'), 'the Session arrives with its history')
    await converted.stop()
  } catch (error) {
    await converted.retainDiagnostics()
    throw error
  } finally {
    await converted.cleanup()
  }

  await page.waitForSelector('[data-transfer-download]')
  await discard()
  assert.deepEqual(errors, [])
})

test('a running Session makes the export busy and is named; Retry succeeds once it settles', async () => {
  holding = Promise.withResolvers()
  assert.equal((await host.api('POST', '/api/sessions/' + encodeURIComponent('evals/runner') + '/message', { text: 'M-hold' })).status, 202)
  await holding.promise
  await openTransfers()
  await startExport('evals', 'migrate')
  // The export waits for running work, then reports it; nothing is stopped.
  await waitState('failed', 60000)
  await page.waitForSelector('[data-transfer-job] [data-transfer-busy]')
  assert.deepEqual(await page.$$eval('[data-transfer-job] [data-transfer-busy] li', items => items.map(item => item.textContent)), ['evals/runner'])
  assert.equal(await text('[data-transfer-failure] p'), en.text('agentTransfers.error.busy'))
  await shoot('app-real-export-busy-desktop-en')
  releaseHold()
  await until(async () => JSON.stringify((await host.api('GET', '/api/sessions/' + encodeURIComponent('evals/runner') + '/history')).body).includes('Echo M-hold'), 'held turn finished')
  assert.equal(await frozenOnServer('evals'), true, 'a failed Migrate keeps the freeze')

  await page.waitForSelector('[data-transfer-retry]')
  await page.click('[data-transfer-retry]')
  await waitState('ready')
  const job = await latestJob()
  assert.equal(job.attempt, 2)
  assert.ok((await download()).equals(await storedPackage(job)))
  await discard()
  const question = confirmNext(true)
  await page.click('[data-transfer-frozen-agent="evals"] button')
  await question
  await until(async () => !(await frozenOnServer('evals')), 'unfrozen')
  assert.deepEqual(errors, [])
})

test('an expired export no longer downloads; Retry makes a new file, and Discard and Unfreeze stay available', async () => {
  await openTransfers()
  await startExport('evals', 'migrate')
  await waitState('ready')
  const job = await latestJob()
  // Move the job's expiry into the past, as 24 hours would.
  const metadata = join(host.data, 'state/agent-transfers', job.id + '.json')
  const record = JSON.parse(await readFile(metadata, 'utf8'))
  record.expiresAt = Date.now() - 1000
  await writeFile(metadata + '.tmp', JSON.stringify(record))
  await rename(metadata + '.tmp', metadata)
  await page.reload({ waitUntil: 'networkidle0' })
  await openTransfers()
  await waitState('expired')
  assert.equal(await page.$('[data-transfer-download]'), null)
  assert.equal((await host.api('GET', `/api/agent-transfers/${job.id}/content`)).status, 410)
  await page.waitForSelector('[data-transfer-retry]')
  assert.ok(await page.$('[data-transfer-discard]'))
  assert.ok(await page.$('[data-transfer-unfreeze="evals"]'))
  await shoot('app-real-export-expired-desktop-en')

  await page.click('[data-transfer-retry]')
  await waitState('ready')
  const retried = await latestJob()
  assert.equal(retried.attempt, 2)
  assert.ok((await download()).equals(await storedPackage(retried)))
  await discard()
  const question = confirmNext(true)
  await page.click('[data-transfer-frozen-agent="evals"] button')
  await question
  await until(async () => !(await frozenOnServer('evals')), 'unfrozen')
  assert.deepEqual(errors, [])
})

test('a message sent after the Agent was frozen elsewhere says why, keeps the draft, and the composer then shows the freeze', async () => {
  await openSession('evals/runner')
  await page.waitForFunction(() => document.querySelector('[data-chat-session-id="evals/runner"] [contenteditable]')?.getAttribute('contenteditable') === 'true')
  // Another administrator freezes the Agent; this page hasn't read the change.
  const started = await host.api('POST', '/api/agent-transfers', { requestId: crypto.randomUUID(), operation: 'export', mode: 'migrate', agent: 'evals' })
  assert.equal(started.status, 202, JSON.stringify(started.body))
  await until(async () => (await latestJob()).state === 'ready', 'export ready')
  assert.equal(await page.$('[data-composer-frozen]'), null)
  await sendFromComposer('evals/runner', 'M-raced')
  await page.waitForSelector('[data-chat-session-id="evals/runner"] [data-composer-frozen]')
  const chat = await page.$eval('[data-chat-session-id="evals/runner"]', element => element.textContent)
  assert.ok(chat.includes(chatCatalog.text('chat.send.notSent')), 'the refusal is explained')
  assert.ok(!chat.includes('Echo M-raced'))
  assert.ok((await text('[data-chat-session-id="evals/runner"] [contenteditable]')).includes('M-raced'), 'the draft is kept')
  await shoot('app-chat-send-raced-freeze-desktop-en')
  assert.deepEqual(errors, [])
})

test('Simple mode pauses conversations while main is frozen by a Migrate export, and Resume unfreezes it', async () => {
  // A topic to open; a frozen main takes no new one.
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'topic' })).status, 200)
  await openTransfers()
  await startExport('main', 'migrate')
  await waitState('ready')
  assert.equal(await frozenOnServer('main'), true)
  assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
  for (const [locale, messages, mobile] of [['en', simpleEn, false], ['zh-CN', simpleZh, true], ...(screenshots ? [['en', simpleEn, true], ['zh-CN', simpleZh, false]] : [])]) {
    if (!(await frozenOnServer('main'))) {
      // Freeze main again for the next layout.
      assert.equal((await host.api('POST', '/api/agent-transfers', { requestId: crypto.randomUUID(), operation: 'export', mode: 'migrate', agent: 'main' })).status, 202)
      await until(async () => (await latestJob()).state === 'ready', 'export ready')
    }
    await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1280, height: 860 })
    await setLocale(locale)
    await page.waitForSelector('[data-simple-app] [data-simple-paused]', { timeout: 15000 })
    assert.equal(await text('[data-simple-paused] span'), messages.text('simple.paused.notice'))
    assert.equal(await page.$eval('[data-simple-new-topic]', button => button.disabled), true, 'no new topic while main is frozen')
    await page.waitForSelector('[data-chat-session-id="topic"] [data-composer-action="send"]')
    assert.equal(await page.$eval('[data-composer-action="send"]', button => button.disabled), true, 'no message while main is frozen')
    assert.equal(await page.$eval('[data-chat-session-id="topic"] [contenteditable]', editor => editor.getAttribute('contenteditable')), 'false')
    assert.equal(await page.$('[data-composer-frozen]'), null, 'the paused notice explains it once')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await shoot(`app-simple-paused-${mobile ? 'mobile' : 'desktop'}-${locale}`)
    const question = confirmNext(true)
    await page.click('[data-simple-resume]')
    assert.equal(await question, messages.text('simple.paused.resumeConfirm'))
    await page.waitForFunction(() => !document.querySelector('[data-simple-paused]'))
    assert.equal(await frozenOnServer('main'), false)
    assert.equal(await page.$eval('[data-simple-new-topic]', button => button.disabled), false)
    await page.waitForFunction(() => document.querySelector('[data-chat-session-id="topic"] [contenteditable]')?.getAttribute('contenteditable') === 'true')
    // The ready Migrate file still occupies the slot; the next layout exports again.
    const job = await latestJob()
    assert.equal((await host.api('DELETE', `/api/agent-transfers/${job.id}`)).status, 202)
    await until(async () => (await host.api('GET', '/api/agent-transfers')).body.occupiedJobId == null, 'slot freed')
  }
  assert.deepEqual(errors, [])
})
