// Switching a Session's runtime from the composer's model picker, on a real Main with a scripted
// Responses provider and a scripted ACP agent: Foxwarm to an external runtime and back without a
// reload, the states that block it, who sees the entry, and the picker's own keyboard behavior.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes Chinese light/dark, desktop/phone screenshots.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const chat = id => `[data-chat-session-id="${id}"]`
const picker = id => `${chat(id)} .foxwarm-model-selector-trigger:not([data-acp-trigger])`
const popup = '[data-model-selector-popup]'
const entry = '[data-runtime-switch-entry]'
const direct = id => `${chat(id)} [data-runtime-switch-trigger]`
const panel = '[data-acp-panel]'
const menu = '[role="menu"]'
const option = value => `${menu} [data-context-menu-key="runtime-option-${value}"]`
const dialog = '[data-runtime-switch-dialog]'
const confirm = `${dialog} [data-form-dialog-submit]:not(:disabled)`
const models = baseUrl => JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl, models: ['wire', 'writer', 'drafts'] } } })
const SAM = 'synthetic-sam'

async function listen(handler) {
  const server = createServer((request, response) => void handler(request, response).catch(error => { response.writeHead(500); response.end(String(error)) }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close() } }
}
async function bodyOf(request) {
  let raw = ''
  for await (const chunk of request) raw += chunk
  return raw
}
async function openChat(page, id) {
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForSelector(`${chat(id)} form`, { visible: true })
}
async function openPicker(page, id) {
  await page.waitForSelector(picker(id), { visible: true })
  await page.click(picker(id))
  await page.waitForSelector(`${popup} input[type=search]:focus`)
}
const texts = (page, selector) => page.$$eval(selector, els => els.map(el => el.textContent))

test('the model picker switches the runtime and back, and the session list no longer offers it', async () => {
  let release
  const held = new Promise(resolve => { release = resolve })
  const provider = await listen(async (request, response) => {
    const raw = await bodyOf(request)
    if (raw.includes('HOLD')) await held
    const output = raw.includes('WAIT-INPUT') && !raw.includes('function_call_output')
      ? [{ type: 'function_call', call_id: 'wait-input', name: 'wait', arguments: JSON.stringify({ waitForInput: true }) }]
      : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Noted.' }] }]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  })
  const prompts = []
  const agent = await listen(async (request, response) => {
    if (request.url === '/settings') return response.end(JSON.stringify({ atlasOptions: { default: 'Default', high: 'High' } }))
    await bodyOf(request)
    prompts.push(() => response.end(JSON.stringify({ text: 'External reply.', usage: { totalTokens: 420, inputTokens: 380, outputTokens: 40 } })))
  })
  const fixture = await createHostFixture('runtime-switch', { env: { ACP_TEST_CONTROL: agent.url } })
  const send = (id, text) => fixture.api('POST', `/api/sessions/${id}/message`, { text }).then(result => assert.equal(result.status, 202))
  const state = async id => (await fixture.api('GET', `/api/sessions/${id}/history`)).body.session
  try {
    const script = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url))
    const launcher = join(fixture.root, 'launcher')
    const quote = word => "'" + word.replaceAll("'", "'\\''") + "'"
    await writeFile(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)}\n`, { mode: 0o700 })
    const config = join(fixture.data, 'state/config.yaml')
    await writeFile(config, (await readFile(config, 'utf8')) + `claudeCode:\n  adapter: ${JSON.stringify(launcher)}\nacpRuntimes:\n  antigravity:\n    profile: antigravity\n    executable: ${JSON.stringify(launcher)}\naccess:\n  identities:\n    sam:\n      token: ${SAM}\n      surfaces:\n        webui:\n          role: member\n          agents: [main]\n`)
    await writeFile(fixture.modelPath, models(provider.url))
    await fixture.start()
    for (const sessionId of ['swap', 'busy', 'waiting']) assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId })).status, 200)
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 820 })
    await send('swap', 'Plan the release notes.')
    await until(async () => { const row = await state('swap'); return !row.busy && !row.runtimeState?.processing && row.messageCount > 1 }, 'first turn')
    await openChat(page, 'swap')

    // The row menu keeps its other items and has no runtime entry.
    await page.click('[data-session-id="swap"]', { button: 'right' })
    await page.waitForSelector(`${menu} [data-context-menu-key="copy-id"]`)
    assert.equal(await page.$(`${menu} [data-context-menu-key*="runtime"]`), null)
    await page.keyboard.press('Escape')
    await page.waitForSelector(menu, { hidden: true })

    // The entry shares the footer's row, takes no focus, and Enter in the filter still picks a model.
    await openPicker(page, 'swap')
    await page.waitForSelector(entry)
    assert.deepEqual(await texts(page, entry), ['Runtime: Foxwarm'])
    assert(await page.$eval('[data-model-actions]', el => el.offsetHeight <= 46 && !!el.querySelector('[data-runtime-switch-entry]')))
    assert(await page.$eval(`${popup} input[type=search]`, el => el === document.activeElement))
    await page.keyboard.type('writer')
    await page.keyboard.press('Enter')
    await page.waitForSelector(popup, { hidden: true })
    await page.waitForSelector(`${picker('swap')} [title="local/writer"]`)
    assert.equal(await page.$(menu), null)

    // By keyboard: the entry is the last stop, the menu starts on the current choice, Escape returns.
    await openPicker(page, 'swap')
    await page.focus(entry)
    await page.keyboard.press('Enter')
    await page.waitForSelector(`${option('foxwarm')}:focus`)
    assert.equal(await page.$(popup), null)
    assert.deepEqual(await page.$$eval(`${menu} [role=menuitemradio]`, els => els.map(el => [el.textContent, el.getAttribute('aria-checked')])), [['Foxwarm', 'true'], ['Claude Code', 'false'], ['Antigravity', 'false']])
    await page.keyboard.press('Escape')
    await page.waitForSelector(menu, { hidden: true })
    await page.waitForSelector(`${picker('swap')}:focus`)

    const choose = async value => {
      await page.waitForSelector(option(value), { visible: true })
      await page.click(option(value))
      await page.waitForSelector(confirm, { visible: true })
      await page.click(confirm)
      await page.waitForSelector(dialog, { hidden: true })
    }
    // Cancelling leaves the runtime and returns to the picker's trigger.
    await openPicker(page, 'swap')
    await page.click(entry)
    await page.waitForSelector(option('antigravity'), { visible: true })
    await page.click(option('antigravity'))
    await page.waitForSelector(confirm, { visible: true })
    await page.keyboard.press('Escape')
    await page.waitForSelector(dialog, { hidden: true })
    await page.waitForSelector(`${picker('swap')}:focus`)
    assert.equal((await state('swap')).runtime ?? 'foxwarm', 'foxwarm')

    // Claude Code has no model options yet: its label is the entry, in the same place.
    await openPicker(page, 'swap')
    await page.click(entry)
    await choose('claude-code')
    await page.waitForSelector(direct('swap'), { visible: true })
    assert.match((await texts(page, direct('swap')))[0], /^Claude Code/)
    assert.equal(await page.$(picker('swap')), null)
    // A second press closes the menu it opened.
    await page.click(direct('swap'))
    await page.waitForSelector(option('antigravity'), { visible: true })
    await page.click(direct('swap'))
    await page.waitForSelector(menu, { hidden: true })
    // Between external runtimes, then back to Foxwarm with its model restored.
    await page.click(direct('swap'))
    await choose('antigravity')
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent.startsWith('antigravity'), {}, direct('swap'))
    await page.click(direct('swap'))
    await choose('foxwarm')
    await page.waitForSelector(`${picker('swap')} [title="local/writer"]`)
    assert.equal(await page.$(direct('swap')), null)

    // Confirmed with Enter, the new picker's trigger takes the focus in both directions and works at once.
    const confirmByKeyboard = async value => {
      await page.waitForSelector(`${menu} [role=menuitemradio]:focus`)
      await page.focus(option(value))
      await page.keyboard.press('Enter')
      await page.waitForSelector(confirm, { visible: true })
      await page.focus(confirm)
      await page.keyboard.press('Enter')
      await page.waitForSelector(dialog, { hidden: true })
    }
    await openPicker(page, 'swap')
    await page.focus(entry)
    await page.keyboard.press('Enter')
    await confirmByKeyboard('antigravity')
    await page.waitForSelector(`${direct('swap')}:focus`)
    await page.keyboard.press('Enter')
    await confirmByKeyboard('foxwarm')
    await page.waitForSelector(`${picker('swap')}:focus`)
    await page.keyboard.press('Enter')
    await page.waitForSelector(`${popup} input[type=search]:focus`)
    await page.keyboard.press('Escape')
    await page.waitForSelector(popup, { hidden: true })

    // With model options and usage, the external panel carries the entry in its footer.
    await openPicker(page, 'swap')
    await page.click(entry)
    await choose('antigravity')
    await page.waitForSelector(direct('swap'), { visible: true })
    await send('swap', 'Check the external draft.')
    await until(() => prompts.length === 1, 'external prompt')
    const acp = `${chat('swap')} [data-acp-trigger]`
    const blocked = async note => {
      await page.waitForSelector(`${menu} ::-p-text(${note})`, { visible: true })
      assert.deepEqual(await page.$$eval(`${menu} [role=menuitemradio]:not([aria-checked=true])`, els => els.map(el => el.getAttribute('aria-disabled'))), ['true', 'true'])
      await page.click(`${menu} [role=menuitemradio]:not([aria-checked=true])`)
      assert.equal(await page.$(dialog), null)
      await page.keyboard.press('Escape')
      await page.waitForSelector(menu, { hidden: true })
    }
    await page.waitForSelector(acp, { visible: true })
    await page.click(acp)
    await page.waitForSelector(`${panel} ${entry}`, { visible: true })
    assert.deepEqual(await texts(page, entry), ['Runtime: Antigravity'])
    await page.click(entry)
    await blocked('This session is working.')
    prompts[0]()
    await until(async () => { const row = await state('swap'); return !row.busy && !row.runtimeState?.processing }, 'external turn')

    await openChat(page, 'busy')
    await send('busy', 'HOLD this turn.')
    await until(async () => (await state('busy')).busy, 'busy turn')
    await openPicker(page, 'busy')
    await page.click(entry)
    await blocked('This session is working.')
    await openChat(page, 'waiting')
    await send('waiting', 'WAIT-INPUT')
    await until(async () => (await state('waiting')).runtimeState?.state === 'waiting', 'waiting turn')
    await openPicker(page, 'waiting')
    await page.click(entry)
    await blocked('This session is waiting.')

    if (shots) await screenshots(page)

    // On a phone the menu is a bottom sheet; the external Session switches back there too.
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForFunction(() => !!window.foxwarmTest)
    await openChat(page, 'swap')
    await page.waitForSelector(acp, { visible: true })
    await page.tap(acp)
    await page.waitForSelector(`${panel} ${entry}`, { visible: true })
    await page.tap(entry)
    await page.waitForSelector(`[data-context-menu-sheet] [data-context-menu-key="runtime-option-foxwarm"]`, { visible: true })
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {}))))
    assert(await page.$eval(option('foxwarm'), el => el.getBoundingClientRect().height >= 44))
    await page.tap(option('foxwarm'))
    await page.waitForSelector(confirm, { visible: true })
    await page.tap(confirm)
    await page.waitForSelector(dialog, { hidden: true })
    await page.waitForSelector(`${picker('swap')} [title="local/writer"]`)
    // The trigger takes the focus, not a text field that would raise the keyboard.
    await page.waitForSelector(`${picker('swap')}:focus`)

    // A member keeps the picker without the entry.
    const context = await page.browser().createBrowserContext()
    const member = await context.newPage()
    await member.setViewport({ width: 1280, height: 820 })
    await member.evaluateOnNewDocument(token => localStorage.setItem('foxwarm_token', token), SAM)
    await member.setCookie({ name: 'foxwarm_token', value: SAM, url: fixture.origin })
    await member.goto(fixture.origin, { waitUntil: 'networkidle0' })
    await member.waitForFunction(() => !!window.foxwarmTest)
    await openChat(member, 'swap')
    await openPicker(member, 'swap')
    await member.waitForNetworkIdle()
    assert.equal(await member.$(entry), null)
    await context.close()
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    release()
    await fixture.cleanup()
    provider.close()
    agent.close()
  }

  async function screenshots(page) {
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'claude', runtime: 'claude-code' })).status, 200)
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'native' })).status, 200)
    for (const [id, name] of Object.entries({ swap: '外部草稿', busy: '整理工单', waiting: '等待确认', claude: '重构讨论', native: '发布说明' })) await fixture.api('POST', `/api/sessions/${id}/name`, { name })
    const settle = () => page.evaluate(() => Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {}))))
    for (const phone of [false, true]) for (const mode of ['light', 'dark']) {
      await page.setViewport(phone ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width: 1440, height: 900 })
      await page.evaluate(mode => {
        localStorage.setItem('foxwarm_locale_v1', 'zh-CN')
        localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode }))
      }, mode)
      await page.reload({ waitUntil: 'networkidle0' })
      await page.waitForFunction(() => !!window.foxwarmTest)
      const press = selector => phone ? page.tap(selector) : page.click(selector)
      const shoot = async name => {
        if (!phone) await page.mouse.move(2, 2)
        await settle()
        await page.screenshot({ path: join(shots, `${phone ? 'phone' : 'desktop'}-${mode}-${name}.png`), captureBeyondViewport: false })
      }
      const closeMenu = async () => { await page.keyboard.press('Escape'); await page.waitForSelector(menu, { hidden: true }) }
      const show = async selector => { await page.waitForSelector(selector, { visible: true }); await press(selector) }
      await openChat(page, 'native')
      await show(picker('native'))
      await page.waitForSelector(entry, { visible: true })
      await shoot('foxwarm-1-picker')
      await press(entry)
      await page.waitForSelector(option('antigravity'), { visible: true })
      await shoot('foxwarm-2-menu')
      await press(option('antigravity'))
      await page.waitForSelector(confirm, { visible: true })
      await shoot('foxwarm-3-dialog')
      await page.keyboard.press('Escape')
      await page.waitForSelector(dialog, { hidden: true })
      await openChat(page, 'busy')
      await show(picker('busy'))
      await show(entry)
      await page.waitForSelector(option('antigravity'), { visible: true })
      await shoot('foxwarm-4-busy')
      await closeMenu()
      await openChat(page, 'swap')
      await show(`${chat('swap')} [data-acp-trigger]`)
      await page.waitForSelector(`${panel} ${entry}`, { visible: true })
      await shoot('external-1-panel')
      await press(entry)
      await page.waitForSelector(option('foxwarm'), { visible: true })
      await shoot('external-2-menu')
      await closeMenu()
      await openChat(page, 'claude')
      await page.waitForSelector(direct('claude'), { visible: true })
      await shoot('external-3-claude-code')
      await press(direct('claude'))
      await page.waitForSelector(option('foxwarm'), { visible: true })
      await shoot('external-4-claude-code-menu')
      await closeMenu()
    }
    await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'en'))
  }
})

test('the picker has no runtime entry when Foxwarm is the only available runtime', async () => {
  const fixture = await createHostFixture('runtime-switch-single')
  try {
    await writeFile(fixture.modelPath, models('http://127.0.0.1:9'))
    await fixture.start()
    const status = (await fixture.api('GET', '/api/setup/status')).body
    assert.equal(status.capabilities.claudeCode, null)
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'only' })).status, 200)
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 820 })
    await openChat(page, 'only')
    const answered = page.waitForResponse(response => response.url().endsWith('/api/setup/status'))
    await openPicker(page, 'only')
    await answered
    await page.waitForNetworkIdle()
    assert.equal(await page.$(entry), null)
    assert(await page.$(`${popup} [data-model-actions]`))
    // A Session already on Claude Code keeps its name and the way back.
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'claude', runtime: 'claude-code' })).status, 200)
    await openChat(page, 'claude')
    await page.waitForSelector(direct('claude'), { visible: true })
    await page.click(direct('claude'))
    await page.waitForSelector(option('foxwarm'), { visible: true })
    assert.deepEqual(await texts(page, `${menu} [role=menuitemradio]`), ['Foxwarm', 'Claude Code'])
    await page.click(option('foxwarm'))
    await page.waitForSelector(confirm, { visible: true })
    await page.click(confirm)
    await page.waitForSelector(picker('claude'), { visible: true })
  } finally {
    await fixture.cleanup()
  }
})
