// "Also send to it" on a mentioned Session, against a real Main and a scripted model: ticking, what
// both Sessions receive and show, going back to the original message, and refusals. Names are fictional.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const host = await createHostFixture('notified-sessions')
const shots = screenshotDir(import.meta.url)
const received = [], errors = [], pageErrors = [], held = []
let page, planning, release, docs, hold = null
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

const answer = response => {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Understood.' }] }], usage: { input_tokens: 35, output_tokens: 4 } } }) + '\n\n')
}
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const content = (JSON.parse(raw).input ?? []).filter(row => row.role === 'user').flatMap(row => row.content ?? [])
    const text = content.map(part => part.text ?? '').join('\n')
    received.push({ text, images: content.filter(part => part.type === 'input_image').length })
    if (hold && text.includes(hold)) held.push(() => answer(response)); else answer(response)
  } catch (error) { errors.push(error.stack); response.destroy() }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['tide-large'] } } }))

const form = '.foxwarm-chat-composer-form', editor = `${form} .foxwarm-chat-composer-textarea`, toggle = `${form} [data-composer-notify]`
const SOURCE = 'This message was also delivered to the Sessions marked notify. Some or all of it may be meant for them, not you.'
const visible = selector => page.waitForSelector(selector, { visible: true })
const shot = async name => { if (shots) { await sleep(350); await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false }) } }
const desktop = () => page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false })
const phone = () => page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
const checks = () => page.$$eval(toggle, nodes => nodes.map(node => node.getAttribute('aria-checked')))
const key = async (...keys) => { for (const name of keys.slice(0, -1)) await page.keyboard.down(name); await page.keyboard.press(keys.at(-1)); for (const name of keys.slice(0, -1)) await page.keyboard.up(name) }
const send = () => key('Control', 'Enter')
const at = id => visible(`[data-chat-session-id="${id}"] ${editor}`)
const open = async id => { await page.evaluate(id => window.foxwarmTest.switchToSession(id), id); await at(id) }
const history = async id => (await host.api('GET', `/api/sessions/${encodeURIComponent(id)}/history`)).body
const archive = (id, archived) => host.api('POST', '/api/session-list/archive', { sessionIds: [id], archived })
async function clear() { await page.click(editor); await key('Control', 'a'); await page.keyboard.press('Backspace') }
async function pick(query, id) { await page.keyboard.type('@' + query); const row = `[data-composer-mentions] [data-mention-row="session:${id}"]`; await visible(row); await page.click(row) }
async function show(id, { locale, theme = 'light' } = {}) {
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
  if (locale) await page.evaluate(locale => localStorage.setItem('foxwarm_locale_v1', locale), locale)
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page); await open(id)
}
const lastFor = (note, body) => received.findLast(item => item.text.includes(note) && item.text.includes(body))

before(async () => {
  await host.start()
  const create = async (name, title) => {
    const id = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: name })).body.sessionId
    assert.equal((await host.api('POST', `/api/sessions/${encodeURIComponent(id)}/message`, { text: `/session rename "${title}"` })).status, 200)
    return id
  }
  planning = await create('planning', 'Planning'); release = await create('release', '发布说明'); docs = await create('docs', '文档整理')
  page = await host.openApp(); page.on('pageerror', error => pageErrors.push(error.message))
  await desktop(); await show(planning, { locale: 'zh-CN' })
})
after(async () => {
  try { held.splice(0).forEach(run => run()); model.close(); if (page) await host.stop() } finally { await host.cleanup() }
  assert.deepEqual(errors, []); assert.deepEqual(pageErrors, [])
})

test('ticking is a choice in the draft: caret, undo, reload and keyboard', async () => {
  await clear(); await pick('发布', release); await page.keyboard.type(' 你看看这里')
  assert.deepEqual(await checks(), ['false'])
  await shot('unticked-desktop-light')
  await page.click(toggle); assert.deepEqual(await checks(), ['true'])
  await page.keyboard.type('，谢谢')
  assert.match(await page.$eval(editor, node => node.textContent), /你看看这里，谢谢$/, 'the caret stayed')
  await key('Control', 'z'); await key('Control', 'z'); assert.deepEqual(await checks(), ['false'])
  await key('Control', 'Shift', 'Z'); assert.deepEqual(await checks(), ['true'])
  await until(() => page.evaluate(() => Object.values(localStorage).some(value => value.includes('"notify":true'))), 'draft saved')
  await show(planning); assert.deepEqual(await checks(), ['true'])
  await page.focus(toggle); await page.keyboard.press('Space'); assert.deepEqual(await checks(), ['false'])
  assert.equal(await page.evaluate(selector => document.activeElement === document.querySelector(selector), toggle), true)
  await page.keyboard.press('Space'); assert.deepEqual(await checks(), ['true'])
  await clear()
  await page.evaluate((selector, id) => {
    const data = new DataTransfer(); data.setData('text/plain', `see <ref session="${id}" notify="true">发布说明</ref>`)
    document.querySelector(selector).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, editor, release)
  assert.deepEqual(await checks(), ['false'], 'copied text never sends')
  await clear()
})

test('both Sessions receive the same text and image, and the copy leads back', async () => {
  await pick('发布', release); await page.click(toggle); await page.keyboard.type(' ')
  await pick('文档', docs); await page.keyboard.type(' 看看这张图')
  await page.evaluate(async (selector, data) => {
    const file = new File([Uint8Array.from(atob(data), char => char.charCodeAt(0))], 'chart.png', { type: 'image/png' })
    const transfer = new DataTransfer(); transfer.items.add(file)
    document.querySelector(selector).dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
  }, editor, PNG.toString('base64'))
  assert.deepEqual(await checks(), ['true', 'false'])
  await shot('ticked-desktop-light')
  await send()
  await until(() => lastFor(SOURCE, '看看这张图') && lastFor('The user mentioned you', '看看这张图'), 'both requests')
  const own = lastFor(SOURCE, '看看这张图'), copy = lastFor('The user mentioned you', '看看这张图')
  const sent = `<ref session="${release}" notify="true">发布说明</ref> <ref session="${docs}">文档整理</ref> 看看这张图`
  assert(own.text.includes(sent) && copy.text.includes(sent)); assert.equal(own.images, 1); assert.equal(copy.images, 1)
  const row = (await history(planning)).messages.find(message => message.role === 'user' && JSON.stringify(message).includes('看看这张图'))
  assert(copy.text.includes(`The user mentioned you in Session ${planning} at msg#${row.__meta.seq}. Read it with ctl history recall.`), copy.text)
  await sleep(500); assert.equal((await history(docs)).messages.some(message => JSON.stringify(message).includes('看看这张图')), false)
  await visible('[data-message-reference][data-notified]')
  assert.equal((await page.$$('[data-message-reference][data-notified]')).length, 1)
  await visible('[data-notified="sent"]'); assert.match(await page.$eval('[data-notified]', node => node.textContent), /已同时发给它$/)
  await shot('sent-desktop-light')
  await open(release)
  await visible('[data-session-communication="received"] [data-source-message]'); await visible('[data-session-communication] img')
  await shot('copy-desktop-light')
  await page.click('[data-source-message]'); await at(planning)
  await page.waitForFunction(seq => { const box = document.querySelector(`[data-detail-seq="${seq}"]`)?.getBoundingClientRect(); return box && box.top >= 0 && box.bottom <= innerHeight }, {}, row.__meta.seq)
})

test('a Session that cannot take it keeps the message in the composer; a late one is reported', async () => {
  assert.equal((await archive(docs, true)).status, 200)
  try {
    await clear()
    // Mentioned before it was archived.
    await archive(docs, false); await pick('文档', docs); await page.click(toggle); await page.keyboard.type(' 归档以后'); await archive(docs, true)
    const before = received.length
    await send()
    const failure = await visible('[data-composer-send-failure]')
    assert.match(await failure.evaluate(node => node.textContent), /文档整理 已归档/)
    assert.deepEqual(await checks(), ['true']); assert.match(await page.$eval(editor, node => node.textContent), /归档以后/)
    await sleep(300); assert.equal(received.length, before); assert.equal(await page.$('[data-pending-row]'), null)
    await shot('refused-desktop-light')
    await page.click(toggle); await send()
    await until(() => received.slice(before).some(item => item.text.includes('归档以后')), 'sent without it')
    assert(!received.at(-1).text.split('归档以后')[1].includes('also delivered'))
    // Accepted while the turn runs, archived before the message is read.
    await archive(docs, false); hold = '先忙一会儿'
    await page.keyboard.type(hold); await send(); await until(() => held.length, 'held turn')
    await pick('文档', docs); await page.click(toggle); await page.keyboard.type(' 排队中'); await send()
    await until(async () => (await history(planning)).queuedMessages?.length, 'queued')
    const label = () => page.$$eval('[data-notified]', nodes => nodes.at(-1).textContent)
    await visible('[data-notified="waiting"]'); assert.match(await label(), /[^已]同时发给它$/)
    await archive(docs, true); hold = null; held.splice(0).forEach(run => run())
    await page.waitForFunction(() => [...document.querySelectorAll('[data-system-event]')].some(node => node.textContent.includes('没有发给 文档整理')))
    await visible('[data-notified="failed"]'); assert.match(await label(), /没有发给它$/)
    await shot('late-failure-desktop-light')
    await show(planning); await visible('[data-notified="failed"]'); assert.match(await label(), /没有发给它$/)
  } finally { hold = null; held.splice(0).forEach(run => run()); await archive(docs, false) }
})

test('a refusal never joins newer text: it waits in the list with its image, to be edited and sent alone', async () => {
  await clear(); await pick('文档', docs); await page.click(toggle); await page.keyboard.type(' only-docs')
  await page.evaluate(async (selector, data) => {
    const transfer = new DataTransfer(); transfer.items.add(new File([Uint8Array.from(atob(data), char => char.charCodeAt(0))], 'old.png', { type: 'image/png' }))
    document.querySelector(selector).dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
  }, editor, PNG.toString('base64'))
  await archive(docs, true)
  await page.setRequestInterception(true)
  const slow = []
  const intercept = request => { if (request.method() === 'POST' && request.url().endsWith('/message') && !slow.done) slow.push(request); else void request.continue() }
  page.on('request', intercept)
  try {
    const before = received.length
    await send(); await until(() => slow.length, 'held request')
    await page.click(editor); await pick('发布', release); await page.click(toggle); await page.keyboard.type(' only-release')
    slow.done = true; await slow[0].continue()
    await visible('[data-pending-row="failed"]')
    const reason = await page.$eval('[data-pending-messages] [role="alert"]', node => node.textContent)
    assert.match(reason, /文档整理 已归档。编辑这条消息/); assert.doesNotMatch(reason, /输入框里/)
    assert.equal(await page.$('[data-composer-send-failure]'), null)
    assert.deepEqual(await checks(), ['true']); assert.doesNotMatch(await page.$eval(editor, node => node.textContent), /only-docs/)
    await shot('refused-with-draft-desktop-light')
    await page.click('[data-pending-menu]')
    await (await page.waitForFunction(() => [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.startsWith('编辑')))).click()
    await visible('[data-pending-edit] [data-composer-notify]'); await page.click('[data-pending-edit] [data-composer-notify]')
    await page.click('[data-pending-edit] .fw-button-primary')
    await until(() => received.slice(before).some(item => item.text.includes('only-docs')), 'sent alone')
    const alone = received.slice(before).find(item => item.text.includes('only-docs'))
    assert(!alone.text.split('only-docs').at(-1).includes('only-release')); assert(alone.images > 0)
    await page.waitForFunction(() => !document.querySelector('[data-pending-row]'))
    await page.click(editor); await send()
    await until(() => lastFor('The user mentioned you', 'only-release'), 'the newer message')
    assert(!lastFor('The user mentioned you', 'only-release').text.includes('only-docs'))
  } finally { page.off('request', intercept); await page.setRequestInterception(false); await archive(docs, false) }
})

test('a ticked command stays in the composer', async () => {
  await clear(); await pick('文档', docs); await page.click(toggle)
  for (const command of ['/session rename ', '/stop ']) {
    await page.click(editor); await key('Control', 'Home'); await page.keyboard.type(command); await page.keyboard.press('Escape')
    const text = await page.$eval(editor, node => node.textContent), before = received.length
    await send()
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent.includes('命令不能同时发给别的会话'), {}, form)
    if (command.startsWith('/session')) await shot('command-desktop-light')
    assert.equal(await page.$eval(editor, node => node.textContent), text); assert.deepEqual(await checks(), ['true']); assert.equal(received.length, before)
    await key('Control', 'Home'); for (let count = 0; count < command.length; count++) await page.keyboard.press('Delete')
  }
  await clear()
})

test('on a phone the tick is a tap', async () => {
  await phone(); await show(planning); await page.tap(editor); await clear()
  await pick('发布', release); await page.keyboard.type(' 手机上看看')
  await page.tap(toggle); assert.deepEqual(await checks(), ['true'])
  await shot('ticked-phone-light')
  await page.tap(`${form} button[type="submit"]`)
  await until(() => lastFor('The user mentioned you', '手机上看看'), 'copy')
  await visible('[data-message-reference][data-notified]'); await shot('sent-phone-light')
  await show(release, { theme: 'dark' }); await visible('[data-source-message]'); await shot('copy-phone-dark')
  await show(planning, { theme: 'dark' }); await visible('[data-notified]'); await shot('sent-phone-dark')
  await desktop(); await show(release, { theme: 'dark', locale: 'en' }); await visible('[data-source-message]'); await shot('copy-desktop-dark')
  await show(planning); await clear(); await pick('发布', release); await page.click(toggle); await shot('ticked-desktop-en')
})
