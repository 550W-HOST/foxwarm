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
  // Back or Forward shows another page; the menu belonged to the old one.
  await closes('history navigation', () => page.evaluate(() => { history.pushState(history.state, '', location.href); history.back() }))
})

test('the app moving its own hash, as opening another Session does, leaves an open menu alone', async () => {
  await closeMenu()
  await openDisplayMenu()
  const before = await page.evaluate(() => location.hash)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), rowIds[3])
  await page.waitForFunction(previous => location.hash !== previous, {}, before)
  await sleep(300)
  assert.ok(await page.$('[role="menu"]'), 'the menu stays open')
  await closeMenu()
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), streamId)
})

test('a row menu button opened from the keyboard focuses its first item and takes focus back', async () => {
  await closeMenu()
  const id = await middleRow()
  // The ⋯ button shows while its row has focus; Tab reaches it from the row.
  await page.focus(row(id))
  for (let step = 0; step < 4 && !(await page.$eval(button(id), element => element === document.activeElement)); step++) await page.keyboard.press('Tab')
  assert.equal(await page.$eval(button(id), element => element === document.activeElement), true, 'Tab reaches the menu button')
  await page.keyboard.press('Enter')
  await page.waitForSelector('[role="menu"] [data-context-menu-key="rename"]')
  await page.waitForFunction(() => document.activeElement?.closest('[role="menu"]') && document.activeElement.matches('[data-context-menu-key]'))
  const first = await page.evaluate(() => document.activeElement.getAttribute('data-context-menu-key'))
  assert.equal(first, await page.$eval('[role="menu"] [data-context-menu-key]', item => item.getAttribute('data-context-menu-key')))
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
  assert.equal(await page.$eval(button(id), element => element === document.activeElement), true, 'focus is back on the menu button')
  // The Chat header's view switch, likewise.
  await page.$eval('[data-timeline-view-switch]', element => element.focus())
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.activeElement?.closest('[role="menu"]'))
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
  assert.equal(await page.$eval('[data-timeline-view-switch]', element => element === document.activeElement), true, 'focus is back on the view switch')
})

test('a menu taller than the viewport scrolls inside it, following the focused item', async () => {
  await closeMenu()
  await page.setViewport({ width: 1280, height: 320 })
  await sleep(300)
  const id = await page.evaluate(ids => ids.find(id => { const box = document.querySelector(`[data-session-id="${id}"]`)?.getBoundingClientRect(); return box && box.top > 60 && box.bottom < innerHeight - 20 }), rowIds)
  assert.ok(id, 'a visible row')
  await openRowMenuByKeyboard(id)
  const fits = await page.evaluate(() => {
    const element = document.querySelector('[role="menu"]')
    const box = element.getBoundingClientRect()
    return { top: box.top, bottom: box.bottom, height: innerHeight, scrolls: element.scrollHeight > element.clientHeight }
  })
  assert.ok(fits.top >= 0 && fits.bottom <= fits.height, 'the menu stays in the viewport: ' + JSON.stringify(fits))
  assert.ok(fits.scrolls, 'the menu scrolls')
  await page.keyboard.press('End')
  const last = await page.evaluate(() => {
    const menu = document.querySelector('[role="menu"]').getBoundingClientRect()
    const item = document.activeElement.getBoundingClientRect()
    return { key: document.activeElement.getAttribute('data-context-menu-key'), inside: item.top >= menu.top - 1 && item.bottom <= menu.bottom + 1 }
  })
  assert.equal(last.key, 'delete')
  assert.ok(last.inside, 'the last item scrolled into view')
  await closeMenu()
  await page.setViewport({ width: 1280, height: 1100 })
  await sleep(300)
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

test('on a phone the row menu is a modal sheet that takes focus and closes on Back', async () => {
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.waitForFunction(() => innerWidth < 768)
  // The phone shows the Session list at the app's root.
  await page.evaluate(() => { location.hash = '#' })
  await page.waitForFunction(() => [...document.querySelectorAll('.session-menu-trigger')].some(element => element.getBoundingClientRect().width > 0), { timeout: 10000 })
  await sleep(300)
  const id = await page.evaluate(ids => ids.find(id => {
    const box = document.querySelector(`[data-session-id="${id}"] .session-menu-trigger`)?.getBoundingClientRect()
    return box && box.width > 0 && box.top > 80 && box.bottom < innerHeight - 80
  }), rowIds)
  assert.ok(id, 'a row with its menu button on screen')
  const inSheet = () => page.evaluate(() => !!document.querySelector('[data-bottom-sheet]')?.contains(document.activeElement))
  // From a keyboard: focus moves into the sheet, Tab and Shift+Tab stay inside it (the app's
  // modal focus trap), and Escape gives focus back to the menu button.
  await page.focus(button(id))
  await page.keyboard.press('Enter')
  await page.waitForSelector('[data-bottom-sheet][role="dialog"][aria-modal="true"] [data-context-menu-key="rename"]')
  await page.waitForFunction(() => document.querySelector('[data-bottom-sheet]').contains(document.activeElement))
  const count = await page.$$eval('[data-bottom-sheet] button:not(:disabled)', items => items.length)
  for (let step = 0; step <= count; step++) {
    await page.keyboard.press('Tab')
    assert.ok(await inSheet(), 'Tab stays in the sheet, step ' + step)
  }
  await page.keyboard.down('Shift')
  for (let step = 0; step <= count; step++) {
    await page.keyboard.press('Tab')
    assert.ok(await inSheet(), 'Shift+Tab stays in the sheet, step ' + step)
  }
  await page.keyboard.up('Shift')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-bottom-sheet]'))
  assert.equal(await page.$eval(button(id), element => element === document.activeElement), true, 'focus is back on the menu button')
  // A tap opens it too, and Back closes it.
  await page.$eval(button(id), element => element.click())
  await page.waitForSelector('[data-bottom-sheet] [data-context-menu-key="rename"]')
  await page.waitForFunction(() => document.querySelector('[data-bottom-sheet]').contains(document.activeElement))
  await page.evaluate(() => { history.pushState(history.state, '', location.href); history.back() })
  await page.waitForFunction(() => !document.querySelector('[data-bottom-sheet]'), { timeout: 3000 })
  assert.deepEqual(errors, [])
})
