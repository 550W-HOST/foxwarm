// Original App with an owned normal Main: open menus survive unrelated updates (a streaming turn that
// scrolls the Chat, Sidebar rows arriving, updating and leaving, scrolling elsewhere), follow their trigger
// when it moves, and still close on outside press, Escape, resize, focus into a frame and item selection.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'

const options = { env: {} }
const host = await createHostFixture('menu-dismissal', options)
options.cwd = host.root
const errors = []
let release = () => {}
const event = (response, value) => response.write('data: ' + JSON.stringify(value) + '\n\n')
const peer = createServer(async (request, response) => {
  try {
    const chunks = []; for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const streaming = JSON.stringify(body.input || []).includes('MENU-STREAM')
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    let text = ''
    if (streaming) {
      // Long paragraphs keep growing the Chat, so its timeline follows the bottom while a menu is open.
      let stop = false
      const released = new Promise(done => { release = () => { stop = true; done() } })
      event(response, { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } })
      for (let index = 0; !stop && index < 600; index++) {
        const delta = `Streaming line ${index}. ${'Readable words keep arriving. '.repeat(4)}\n\n`
        text += delta
        event(response, { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta })
        await Promise.race([sleep(60), released])
      }
    } else text = 'Fixture reply'
    const item = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }
    event(response, { type: 'response.output_item.done', output_index: 0, item })
    event(response, { type: 'response.completed', response: { id: 'menu-dismissal', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 2 } } })
    response.end()
  } catch (error) { errors.push(error.stack); response.destroy() }
})
peer.listen(0, '127.0.0.1'); await once(peer, 'listening')
await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} } }))
await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${peer.address().port}`, models: ['wire'], contextLimit: 100000, asyncCompact: false } } }))
await mkdir(join(host.work, 'memory'), { recursive: true }); await writeFile(join(host.work, 'memory/ONBOOT.md'), ' \n')

let page, streamId
const rowIds = []
const route = id => '/api/sessions/' + encodeURIComponent(id)
async function create(name) {
  const created = await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: name })
  assert.equal(created.status, 200, JSON.stringify(created))
  return created.body.sessionId
}
const row = id => `[data-session-id="${id}"]`
const button = id => `${row(id)} .session-menu-trigger`
const DISPLAY = '[data-session-list-display-options]'
const LIST = '[data-session-list-scroll-container]'
// The open menu's item keys and box; null when no menu is open.
const menu = () => page.evaluate(() => {
  const element = document.querySelector('[role="menu"]')
  if (!element) return null
  const box = element.getBoundingClientRect()
  return { keys: [...element.querySelectorAll('[data-context-menu-key]')].map(item => item.dataset.contextMenuKey), left: box.left, top: box.top, right: box.right, bottom: box.bottom }
})
const box = selector => page.$eval(selector, element => { const { left, top, right, bottom } = element.getBoundingClientRect(); return { left, top, right, bottom } })
// The menu sits against its trigger where the trigger is now: 6px below it, or above it when there is no
// room below, aligned with its start or end edge.
async function assertAttached(trigger, align, label) {
  const [now, anchor] = [await menu(), await box(trigger)]
  assert.ok(now, label + ': the menu is open')
  const vertical = Math.abs(now.top - anchor.bottom - 6) < 1.5 || Math.abs(anchor.top - now.bottom - 6) < 1.5
  const horizontal = align === 'end' ? Math.abs(now.right - anchor.right) < 1.5 : Math.abs(now.left - anchor.left) < 1.5
  assert.ok(vertical && horizontal, `${label}: menu ${JSON.stringify(now)} is attached to ${JSON.stringify(anchor)}`)
}
async function closeMenu() {
  if (await menu()) await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
}
async function openDisplayMenu() {
  await closeMenu()
  await page.click(DISPLAY)
  await page.waitForSelector('[role="menu"] [data-context-menu-key="density"]')
  await sleep(100)
}
async function openRowMenuByKeyboard(id) {
  await closeMenu()
  await page.focus(row(id))
  await page.keyboard.down('Shift'); await page.keyboard.press('F10'); await page.keyboard.up('Shift')
  await page.waitForSelector('[role="menu"] [data-context-menu-key="rename"]')
  await sleep(100)
}
// Something the menu should neither close for nor react to: a scroll in an unrelated container.
const scrollChat = () => page.evaluate(() => {
  const chat = document.querySelector('.foxwarm-chat-messages')
  chat.scrollTop = Math.max(0, chat.scrollTop - 400)
  chat.dispatchEvent(new Event('scroll'))
})
// A row high enough that its menu fits below it, also after the list scrolls it a little either way.
const middleRow = () => page.evaluate(ids => {
  const list = document.querySelector('[data-session-list-scroll-container]').getBoundingClientRect()
  const visible = ids.filter(id => { const box = document.querySelector(`[data-session-id="${id}"]`)?.getBoundingClientRect(); return box && box.top > list.top + 100 && box.bottom < innerHeight - 520 })
  return visible[Math.floor(visible.length / 2)]
}, rowIds)
// Scrolls by about `delta`, in the other direction when the list has no room that way.
const scrollList = delta => page.$eval(LIST, (element, delta) => {
  const room = delta > 0 ? element.scrollHeight - element.clientHeight - element.scrollTop : element.scrollTop
  element.scrollTop += room >= Math.abs(delta) ? delta : -delta
}, delta)

before(async () => {
  await host.start()
  streamId = await create('menu-stream')
  for (let index = 0; index < 28; index++) rowIds.push(await create(`menu-row-${String(index).padStart(2, '0')}`))
  page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1280, height: 1100 })
  await page.waitForSelector(row(rowIds.at(-1)))
  const loaded = page.waitForResponse(response => response.url().includes(route(streamId) + '/history'))
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), streamId)
  await loaded
})
after(async () => {
  release()
  try { if (page) await host.stop() } finally { await host.cleanup(); peer.closeAllConnections(); await new Promise(done => peer.close(done)) }
})

test('the display menu stays open and attached while the selected Session streams and other containers scroll', async () => {
  // Detailed rows, so that a row field can change while the menu is open.
  await openDisplayMenu()
  if ((await page.$eval('[role="menu"] [data-context-menu-key="density"]', item => item.getAttribute('aria-checked'))) !== 'true') await page.click('[role="menu"] [data-context-menu-key="density"]')
  try { await streamingChecks() } finally {
    release()
    await until(async () => !(await host.api('GET', route(streamId) + '/history')).body.session.busy, 'stream completion')
  }
  await sleep(300)
  await assertAttached(DISPLAY, 'end', 'display menu after the turn completed')
  await closeMenu()
})
async function streamingChecks() {
  const accepted = await host.api('POST', route(streamId) + '/message', { text: 'MENU-STREAM' })
  assert.ok([200, 202].includes(accepted.status), JSON.stringify(accepted))
  await page.waitForFunction(() => document.querySelector('.foxwarm-chat-messages')?.textContent.includes('Streaming line 12'), { timeout: 15000 }).catch(async error => {
    const history = await host.api('GET', route(streamId) + '/history')
    throw new Error('No streaming text: ' + JSON.stringify({ history: history.body, chat: await page.evaluate(() => document.querySelector('.foxwarm-chat-messages')?.textContent.slice(0, 400)), errors, output: host.output?.slice(-3000) }), { cause: error })
  })
  const before = await page.$eval('.foxwarm-chat-messages', element => element.scrollTop)
  await openDisplayMenu()
  await assertAttached(DISPLAY, 'end', 'display menu at open')
  await sleep(1500)
  // The streaming turn kept following the bottom of the Chat underneath the menu.
  assert.ok(await page.$eval('.foxwarm-chat-messages', element => element.scrollTop) > before, 'the Chat scrolled while streaming')
  await assertAttached(DISPLAY, 'end', 'display menu during streaming')
  await scrollChat()
  await sleep(200)
  await assertAttached(DISPLAY, 'end', 'display menu after the Chat scrolled')
  // A submenu item that keeps the menu open changes every row's height; the menu stays.
  await page.hover('[role="menu"] [data-context-menu-key="detailed-fields"]')
  await page.waitForSelector('[data-context-menu-submenu-panel] [data-context-menu-key="field-status"]')
  await page.click('[data-context-menu-submenu-panel] [data-context-menu-key="field-status"]')
  await sleep(300)
  await assertAttached(DISPLAY, 'end', 'display menu after a row field changed')
}

test('a keyboard-opened row menu survives rows arriving, updating and leaving, and follows its row', async () => {
  const id = await middleRow()
  assert.ok(id, 'a middle row is visible')
  await openRowMenuByKeyboard(id)
  // Anchored below the row, at its start.
  const attached = label => assertAttached(row(id), 'start', label)
  await attached('at open')
  const arrived = await create('menu-arrived')
  await page.waitForSelector(row(arrived))
  await sleep(200)
  await attached('after a row arrived')
  assert.equal((await host.api('POST', route(rowIds[0]) + '/name', { name: 'Renamed elsewhere' })).status < 300, true)
  await sleep(500)
  await attached('after another row updated')
  assert.equal((await host.api('DELETE', route(arrived))).status < 300, true)
  await page.waitForFunction(selector => !document.querySelector(selector), {}, row(arrived))
  await sleep(200)
  await attached('after a row left')
  const start = await box(row(id))
  await scrollList(60)
  await sleep(200)
  assert.ok(Math.abs((await box(row(id))).top - start.top) > 30, 'the row moved')
  await attached('after the list scrolled down')
  await scrollList(-120)
  await sleep(200)
  await attached('after the list scrolled up')
  await scrollChat()
  await sleep(200)
  await attached('after the Chat scrolled')
  assert.deepEqual((await menu()).keys.includes('rename'), true)
  await closeMenu()
})

test('a right-click menu stays where it opened while the list scrolls underneath', async () => {
  await closeMenu()
  // The row ignores a `contextmenu` event for a second after its keyboard shortcut opened the menu.
  await sleep(1000)
  const id = await middleRow()
  const target = await box(row(id))
  await page.mouse.click(target.left + 40, target.top + 10, { button: 'right' })
  await page.waitForSelector('[role="menu"] [data-context-menu-key="rename"]')
  const opened = await menu()
  await scrollList(80)
  await sleep(200)
  const now = await menu()
  assert.ok(now, 'the point menu stays open')
  assert.deepEqual([now.left, now.top], [opened.left, opened.top])
  await closeMenu()
})

test('remaining dismissals still close an open menu', async () => {
  const closes = async (label, action) => {
    await openDisplayMenu()
    await action()
    await page.waitForFunction(() => !document.querySelector('[role="menu"]'), { timeout: 3000 }).catch(() => { throw new Error(label + ' did not close the menu') })
  }
  await closes('Escape', () => page.keyboard.press('Escape'))
  await closes('an outside press', async () => { const chat = await box('.foxwarm-chat-messages'); await page.mouse.click(chat.left + 30, chat.top + 30) })
  await closes('selecting an item', () => page.click('[role="menu"] [data-context-menu-key="density"]'))
  await page.click(DISPLAY); await page.waitForSelector('[role="menu"]'); await page.click('[role="menu"] [data-context-menu-key="density"]')
  await closes('a resize', () => page.setViewport({ width: 1240, height: 1100 }))
  await closes('focus moving into a frame', () => page.evaluate(() => new Promise(resolve => {
    const frame = document.createElement('iframe')
    frame.dataset.menuDismissalFrame = ''
    frame.srcdoc = '<button>inside</button>'
    frame.onload = () => { frame.contentWindow.document.querySelector('button').focus(); frame.contentWindow.focus(); resolve() }
    document.body.append(frame)
  })))
  await page.evaluate(() => document.querySelector('[data-menu-dismissal-frame]')?.remove())
})

test('the row menu button anchors a menu that follows its row on touch screens', async () => {
  await closeMenu()
  // Puppeteer reloads the page to turn touch emulation on.
  await page.setViewport({ width: 1280, height: 1100, hasTouch: true })
  await page.waitForFunction(() => matchMedia('(pointer: coarse)').matches)
  await page.waitForSelector(row(rowIds.at(-1)))
  await sleep(300)
  const id = await middleRow()
  await page.waitForFunction(selector => getComputedStyle(document.querySelector(selector)).display !== 'none', {}, button(id))
  await page.$eval(button(id), element => element.click())
  await page.waitForSelector('[role="menu"] [data-context-menu-key="rename"]')
  await sleep(100)
  await assertAttached(button(id), 'end', 'row button menu at open')
  const arrived = await create('menu-arrived-touch')
  await page.waitForSelector(row(arrived))
  await sleep(200)
  await assertAttached(button(id), 'end', 'row button menu after a row arrived')
  const start = await box(button(id))
  await scrollList(70)
  await sleep(200)
  assert.ok(Math.abs((await box(button(id))).top - start.top) > 30, 'the row moved: ' + JSON.stringify(await page.$eval(LIST, element => [element.scrollTop, element.scrollHeight, element.clientHeight])))
  await assertAttached(button(id), 'end', 'row button menu after the list scrolled')
  assert.equal((await host.api('DELETE', route(arrived))).status < 300, true)
  await page.waitForFunction(selector => !document.querySelector(selector), {}, row(arrived))
  await sleep(200)
  await assertAttached(button(id), 'end', 'row button menu after a row left')
  await closeMenu()
  assert.deepEqual(errors, [])
})
