// The line under Chat's status on a real Main: background commands and running Sessions below this
// one, also when idle. What the status says and what comes and goes in the line move neither the
// line nor the conversation; the numbers include deeper Sessions and those the list doesn't show;
// the two parts open the command list and the Session panel's Child sessions.
//
// FOXWARM_SCREENSHOT_DIR also keeps screenshots, and a recording of the status text changing.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import sharp from 'sharp'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
if (shots) await mkdir(shots, { recursive: true })
const theme = (id, mode) => JSON.stringify({ version: 3, themeId: id, lightThemeId: id, darkThemeId: id, colorMode: mode })
const fixture = await createHostFixture('status-background')
// Gates the model waits at, by name.
const gates = new Map()
const gate = name => { if (!gates.has(name)) { let open; const passed = new Promise(done => { open = done }); gates.set(name, { passed, open, reached: false }) } return gates.get(name) }
const failures = []
const said = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const { input } = JSON.parse(raw), text = JSON.stringify(input), has = id => text.includes(`"call_id":"${id}"`)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = event => response.write('data: ' + JSON.stringify(event) + '\n\n')
    const done = output => { emit({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }); response.end() }
    const pass = async name => { gate(name).reached = true; await gate(name).passed }
    const hold = [...text.matchAll(/HOLD ([\w-]+)/g)].at(-1)
    if (hold) { await pass(hold[1]); return done(said('HELD')) }
    if (text.includes('PLAN') && !text.includes('PLAN-DONE')) {
      if (!has('count')) {
        await pass('think')
        const thought = '**Comparing the two exports before writing anything down**\n\nThe totals differ.', reasoning = { type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: thought }] }
        emit({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', summary: [] } })
        emit({ type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: thought })
        await pass('call')
        emit({ type: 'response.output_item.done', output_index: 0, item: reasoning })
        const count = call('count', 'exec', { summary: 'Count the rows', command: 'while [ ! -e counted ]; do sleep .05; done', timeout: 60 })
        emit({ type: 'response.output_item.added', output_index: 1, item: { ...count, arguments: '' } }); emit({ type: 'response.output_item.done', output_index: 1, item: count })
        return done([reasoning, count])
      }
      if (!has('check')) return done([call('check', 'exec', { summary: 'Check the totals of every region against the printed table', command: 'while [ ! -e checked ]; do sleep .05; done', timeout: 60 })])
      if (!has('pause')) return done([call('pause', 'wait', { waitForInput: true, reason: 'until the second export arrives' })])
      return done(said('PLAN-DONE'))
    }
    if (text.includes('START') && !has('background')) return done([call('background', 'exec', { summary: 'Watch the exports folder', command: 'while [ ! -e watched ]; do sleep .1; done', timeout: 1 })])
    done(said(`The exports folder is being watched. What I will compare next:\n\n${Array.from({ length: 16 }, (_, index) => `- Region ${index + 1}: rows, totals and the date of the last change`).join('\n')}`))
  } catch (error) { failures.push(error.stack); response.end() }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

let failed = false
try {
  await fixture.start()
  const create = async (id, displayName, parentSessionId) => {
    assert((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id, ...(parentSessionId ? { parentSessionId } : {}) })).status < 300)
    await fixture.api('PATCH', `/api/sessions/${id}`, { displayName })
  }
  await create('lead', 'Compare the exports'); await create('north', 'North region', 'lead'); await create('towns', 'Towns in the north', 'north'); await create('south', 'South region', 'lead')
  const send = (id, text) => fixture.api('POST', `/api/sessions/${id}/message`, { text })
  const session = async id => (await fixture.api('GET', `/api/sessions/${id}/history`)).body.session
  const release = name => gate(name).open()
  const busy = async (id, name) => { await send(id, `HOLD ${name}`); await until(() => gate(name).reached, `${name} runs`) }

  const page = await fixture.openApp()
  await page.setViewport({ width: 1440, height: 900 })
  const open = async (options = {}) => {
    await page.evaluate(({ theme, locale }) => { localStorage.setItem('foxwarm_theme_selection_v3', theme); localStorage.setItem('foxwarm_locale_v1', locale); localStorage.setItem('foxwarm_timeline_view_v1', 'conversation') }, { theme: theme('foxwarm.default', 'light'), locale: 'en', ...options })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => window.foxwarmTest && !document.querySelector('[data-fox-splash]'))
    await page.evaluate(() => window.foxwarmTest.switchToSession('lead'))
    await page.waitForSelector('[data-chat-session-id="lead"] [data-chat-timeline="committed"]')
  }
  const line = () => page.$eval('[data-chat-session-id="lead"] [data-background-line]', element => element.textContent)
  const reads = (text, timeout = 15000) => page.waitForFunction(text => document.querySelector('[data-chat-session-id="lead"] [data-background-line]')?.textContent === text, { timeout, polling: 50 }, text)
  const status = text => page.waitForFunction(text => document.querySelector('[data-runtime-caption]')?.textContent.includes(text) && document.querySelector('.fw-copy-wipe')?.dataset.copyWipe === 'still', { timeout: 15000 }, text)
    .catch(async () => { throw new Error(`The status reads ${await page.$eval('[data-processing-status-slot]', element => element.innerHTML)}, not ${text}`) })
  // Where the conversation, the status and the line are. Rounded: the browser may scroll by parts of a pixel.
  const places = () => page.evaluate(() => {
    const at = (selector, side) => { const element = document.querySelector(`[data-chat-session-id="lead"] ${selector}`)?.getBoundingClientRect(); return element ? Math.round(element[side]) : null }
    return { conversation: at('[data-chat-timeline="committed"]', 'bottom'), slot: at('[data-processing-status-slot]', 'top'), slotHeight: at('[data-processing-status-slot]', 'height'), line: at('[data-background-line]', 'top'), text: at('.fw-copy-wipe', 'left') }
  })
  /** Every frame the browser paints, until the returned function writes them as an animation. */
  const record = async (path, crop) => {
    const client = await page.createCDPSession(), frames = []
    client.on('Page.screencastFrame', ({ data, metadata, sessionId }) => { frames.push({ data: Buffer.from(data, 'base64'), at: metadata.timestamp * 1000 }); void client.send('Page.screencastFrameAck', { sessionId }) })
    await client.send('Page.startScreencast', { format: 'png' }); await sleep(1500)
    return async () => {
      await client.send('Page.stopScreencast'); await client.detach()
      const images = await Promise.all(frames.map(frame => sharp(frame.data).extract(crop).png().toBuffer()))
      await sharp(images, { join: { animated: true } }).webp({ quality: 85, loop: 0, delay: frames.map((frame, index) => Math.max(10, Math.round((frames[index + 1]?.at ?? frame.at + 1500) - frame.at))) }).toFile(path)
    }
  }
  // The line starts where the text of the messages does.
  const aligned = async (target, label) => {
    await target.waitForFunction(() => [...document.querySelectorAll('[data-chat-timeline="committed"] p')].some(element => element.textContent.startsWith('The exports folder')), { timeout: 15000 })
    const at = await target.evaluate(() => {
      const text = [...document.querySelectorAll('[data-chat-timeline="committed"] p')].find(element => element.textContent.startsWith('The exports folder')), range = document.createRange()
      range.selectNodeContents(text)
      return [range.getClientRects()[0].left, document.querySelector('[data-background-line]').firstElementChild.getBoundingClientRect().left].map(Math.round)
    })
    assert.equal(at[1], at[0], label)
  }
  const shot = name => shots && page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false })

  await open()
  assert.equal(await line(), ''); await shot('desktop-light-none')
  const empty = await places(); assert.equal(empty.slotHeight, 56)

  await send('lead', 'START')
  await until(async () => { const row = await session('lead'); return !row.busy && row.runningExecs === 1 }, 'an idle Session with a background command')
  await reads('1 command running'); await sleep(400)
  const idle = await places(); assert.equal(idle.slotHeight, 56)
  await shot('desktop-light-idle-command')

  // Sessions below this one, at any depth, come and go in the line alone.
  await busy('north', 'north'); await reads('1 command · 1 child session running')
  await busy('towns', 'towns'); await reads('1 command · 2 child sessions running')
  assert.deepEqual(await places(), idle)
  assert.equal(await page.$eval('[data-background-line]', element => Math.round(element.getBoundingClientRect().top + element.getBoundingClientRect().height)), idle.slot + 56)

  // The status text changes above it, from short to long and to none.
  await send('lead', 'PLAN'); await until(() => gate('think').reached, 'the plan'); await page.waitForSelector('[data-runtime-caption] .fw-copy-wipe-layer[data-decorative]')
  await sleep(1500)
  const busyPlaces = await places(); assert.equal(busyPlaces.slotHeight, 56); assert.equal(busyPlaces.line, busyPlaces.slot + 32)
  await aligned(page, 'full width')
  await page.evaluate(() => { localStorage.setItem('foxwarm_chat_full_width_v1', 'false') }); await open(); await reads('1 command · 2 child sessions running'); await aligned(page, 'limited width')
  await page.evaluate(() => { localStorage.removeItem('foxwarm_chat_full_width_v1') }); await open(); await reads('1 command · 2 child sessions running')
  await until(async () => isDeepStrictEqual(await places(), busyPlaces), 'the same places').catch(async () => assert.deepEqual(await places(), busyPlaces))
  await shot('desktop-light-both')
  const recording = shots && await record(join(shots, 'status-changes.webp'), await page.$eval('[data-processing-status-slot]', element => { const { left, top } = element.getBoundingClientRect(); return { left: Math.round(left) - 12, top: Math.round(top) - 70, width: 640, height: 150 } }))
  const steps = [['Comparing the two exports', () => release('think')], ['Count the rows', () => release('call')], ['Check the totals', () => writeFile(join(fixture.work, 'counted'), '')], ['until the second export', () => writeFile(join(fixture.work, 'checked'), '')]]
  for (const [text, next] of steps) {
    await next(); await status(text)
    const now = await places(); assert.deepEqual([now.line - now.slot, now.slotHeight, now.text], [32, 56, busyPlaces.text], text)
    if (recording) await sleep(1300)
  }
  await recording?.()
  await reads('1 command · 2 child sessions running')
  const waiting = await places()
  release('towns'); await reads('1 command · 1 child session running'); release('north'); await reads('1 command running')
  assert.deepEqual(await places(), waiting)

  // The commands open their list; the Sessions open the panel at Child sessions, unfolded.
  await page.click('[data-running-commands-control] button'); await page.waitForSelector('[data-running-command]'); await page.keyboard.press('Escape')
  gates.delete('north2'); await busy('north', 'north2'); await reads('1 command · 1 child session running')
  await page.evaluate(() => { localStorage.setItem('foxwarm_session_panel_v1', JSON.stringify({ open: false, width: 340, collapsed: { children: true } })); window.dispatchEvent(new Event('foxwarm-session-panel-change')) })
  await page.click('button[data-running-children]')
  await page.waitForFunction(() => { const row = document.querySelector('[data-session-panel="lead"] [data-session-panel-child="north"]')?.getBoundingClientRect(); return row && row.top >= 0 && row.bottom <= innerHeight })
  await page.evaluate(() => { localStorage.removeItem('foxwarm_session_panel_v1'); window.dispatchEvent(new Event('foxwarm-session-panel-change')) })
  // A narrower Chat floats the panel.
  await page.setViewport({ width: 1000, height: 900 }); await sleep(500)
  await page.click('button[data-running-children]'); await page.waitForSelector('[data-session-panel="lead"] [data-session-panel-child="north"]')

  // A chat window and an embedded Chat have no Session list or panel: the same line, as plain text.
  const alone = await page.browser().newPage()
  await page.cookies().then(cookies => alone.setCookie(...cookies))
  for (const query of ['foxwarmPopup=chat&foxwarmPopupVersion=1', 'foxwarmEmbed=chat&foxwarmEmbedNonce=status-embed-chat-0001']) {
    await alone.goto(new URL('/?' + query + '&sessionId=lead', page.url()).href, { waitUntil: 'domcontentloaded' })
    const aloneReads = text => alone.waitForFunction(text => document.querySelector('[data-background-line]')?.textContent === text, { timeout: 15000 }, text)
      .catch(async () => { throw new Error(`${query} reads ${await alone.$eval('[data-background-line]', element => element.textContent).catch(String)}, not ${text}`) })
    await aloneReads('1 command · 1 child session running'); await aligned(alone, query)
    assert.equal(await alone.$('button[data-running-children]'), null)
    gates.delete('alone'); await busy('towns', 'alone'); await aloneReads('1 command · 2 child sessions running')
    release('alone'); await aloneReads('1 command · 1 child session running')
  }
  await alone.close(); await page.bringToFront()

  // A phone: one line, touch areas past it, and the Sessions open the panel's sheet, unfolded.
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }); await open()
  await reads('1 command · 1 child session running'); await aligned(page, 'phone')
  for (const part of ['[data-running-commands-control] button', 'button[data-running-children]']) {
    const touch = await page.$eval(part, element => { const box = element.getBoundingClientRect(), x = box.left + box.width / 2; return { height: Math.round(box.height), hits: [box.top - 3, box.bottom + 14].map(y => element.contains(document.elementFromPoint(x, y))) } })
    assert(touch.height <= 24); assert.deepEqual(touch.hits, [true, true], part)
  }
  await page.evaluate(() => { localStorage.setItem('foxwarm_session_panel_v1', JSON.stringify({ open: false, width: 340, collapsed: { children: true } })); window.dispatchEvent(new Event('foxwarm-session-panel-change')) })
  await page.tap('button[data-running-children]')
  await page.waitForSelector('[data-session-panel-sheet] [data-session-panel-child="north"]', { visible: true })
  await page.evaluate(() => history.back()); await page.waitForSelector('[data-session-panel-sheet]', { hidden: true })
  await page.evaluate(() => { localStorage.removeItem('foxwarm_session_panel_v1'); window.dispatchEvent(new Event('foxwarm-session-panel-change')) })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  if (shots) {
    release('north2'); await reads('1 command running')
    const devices = [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }]]
    let round = 0
    const each = async (name, text, options = { en: [] }) => { for (const [device, viewport] of devices) for (const mode of ['light', 'dark']) for (const locale of ['en', 'zh-CN']) { await page.setViewport(viewport); await open({ theme: theme('foxwarm.default', mode), locale }); await page.waitForFunction(count => document.querySelectorAll('[data-running-commands-control], [data-running-children]').length === count, {}, text); await sleep(500); await shot(`${device}-${mode}-${locale}-${name}`) } }
    await each('commands', 1)
    round++; await busy('north', 'north' + round + 'x'); await busy('towns', 'towns' + round + 'x'); await each('both', 2)
    await writeFile(join(fixture.work, 'watched'), ''); await until(async () => !(await session('lead')).runningExecs && !(await session('lead')).busy, 'the command ended')
    await each('children', 1)
    release('north' + round + 'x'); release('towns' + round + 'x'); await each('none', 0)
    // Decorative copy beside a real heading, from the same row.
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 })
    for (const [name, id, mode] of [['light', 'foxwarm.default', 'light'], ['dark', 'foxwarm.default', 'dark'], ['classic-light', 'foxwarm.classic', 'light'], ['classic-dark', 'foxwarm.classic', 'dark']]) {
      await open({ theme: theme(id, mode) }); gates.delete('look' + name); await busy('lead', 'look' + name)
      const caption = await page.waitForSelector('[data-runtime-caption] .fw-copy-wipe-layer[data-decorative]')
      if (name === 'light' || name === 'dark') { await sleep(500); await shot(`desktop-${name}-status-alone`) }
      await page.evaluate(element => {
        const row = element.closest('[data-runtime-caption]'), copy = row.cloneNode(true)
        copy.querySelector('.fw-copy-wipe-layer').removeAttribute('data-decorative'); copy.querySelector('.fw-copy-wipe-text').textContent = 'Comparing the two exports'
        const box = document.createElement('div'); box.id = 'compare'; box.style.cssText = 'position:fixed;z-index:99999;left:420px;top:300px;width:460px;padding:12px 20px;display:flex;flex-direction:column;background:var(--foxwarm-color-canvas)'
        box.append(row.cloneNode(true), copy); document.body.append(box)
      }, caption)
      await sleep(900); await (await page.$('#compare')).screenshot({ path: join(shots, `decorative-${name}.png`) })
      release('look' + name); await until(async () => !(await session('lead')).busy, 'released')
    }
  }
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'Commands and Sessions run in a line that moves nothing.' }))
} catch (error) {
  failed = true; console.error(failures.join('\n'))
  console.error('Last messages:', JSON.stringify((await fixture.api('GET', '/api/sessions/lead/history').catch(() => null))?.body?.messages?.slice(-4)))
  throw error
} finally {
  await writeFile(join(fixture.work, 'watched'), '').catch(() => {}); for (const item of gates.values()) item.open()
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
