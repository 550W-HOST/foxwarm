// Deleting chosen messages while something else changes, on a real Main: a web search answered in a
// later reply is chosen, counted and deleted with it; Find over the whole Session follows a rewrite;
// and a rewrite closes the confirmation and holds the choice until the new history is on screen.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'

// `holdHistory` keeps reads of the current history waiting, as a slow connection would.
const fixture = await createHostFixture('delete-review', { onPage: page => page.evaluateOnNewDocument(() => {
  localStorage.setItem('foxwarm_timeline_view_v1', 'conversation')
  const native = window.fetch
  window.finds = 0; window.held = []; window.deletions = []
  window.fetch = async (...args) => {
    const url = String(args[0]?.url ?? args[0])
    if (url.includes('/history/find')) window.finds++
    if (url.endsWith('/history/delete')) window.deletions.push(args[1].body)
    if (window.holdHistory && /\/history(\?|$)/.test(url)) await new Promise(done => window.held.push(done))
    return native(...args)
  }
}) })
const failures = []
let requests = 0
const search = { type: 'server_tool_use', id: 'search', name: 'web_search', input: { query: 'second survey' } }
const found = { type: 'web_search_tool_result', tool_use_id: 'search', content: [{ type: 'web_search_result', url: 'https://example.com/survey', title: 'Survey', encrypted_content: 'opaque' }] }
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    requests++
    const { messages } = JSON.parse(raw)
    const all = JSON.stringify(messages), last = JSON.stringify(messages.findLast(row => row.role === 'user'))
    const [reason, content] = !all.includes('Look up the survey') ? ['end_turn', [{ type: 'text', text: 'Noted.' }]]
      : all.includes('Separate findings') ? ['end_turn', [{ type: 'text', text: 'The survey counts late answers.' }]]
      : last.includes('tool_result') ? ['pause_turn', [found, { type: 'text', text: 'Separate findings from the search.' }]]
      : ['tool_use', [search, { type: 'tool_use', id: 'local', name: 'task', input: { action: 'list' } }]]
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ id: 'reply', type: 'message', role: 'assistant', content, stop_reason: reason, usage: { input_tokens: 40, output_tokens: 4 } }))
  } catch (error) { failures.push(error.stack); response.destroy(error) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'anthropic', baseUrl: `http://127.0.0.1:${model.address().port}`, apiKey: 'local', webSearch: true, extraFields: { stream: false }, models: ['wire'], contextLimit: 200000 } } }))

const route = id => '/api/sessions/' + id
const get = async path => { const result = await fixture.api('GET', path); assert.equal(result.status, 200, path + JSON.stringify(result.body)); return result.body }
const history = async id => (await get(route(id) + '/history')).messages
const say = async (id, text) => {
  const from = requests
  assert((await fixture.api('POST', route(id) + '/message', { text })).status < 300)
  await until(() => requests > from, 'request for ' + text)
  await until(async () => { const { session } = await get(route(id) + '/state'); return !session.busy && !session.queueLength }, 'idle after ' + text, 30000)
}
const remove = async (id, messages) => fixture.api('POST', route(id) + '/history/delete', { messages, historyVersion: (await get(route(id) + '/state')).session.historyVersion })
const seqOf = (rows, text) => rows.find(row => JSON.stringify(row.parts).includes(text)).__meta.seq

let page
const open = async id => {
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => window.foxwarmTest && !document.querySelector('[data-fox-splash]'))
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForSelector(`[data-chat-session-id="${id}"] [data-chat-timeline="committed"] [data-search-row]`); await sleep(300)
}
const choose = async () => {
  await page.$eval('[aria-label="Open session options"]', button => button.click())
  await page.waitForSelector('[data-session-ui-settings-menu]')
  await page.$eval('[data-session-ui-advanced]', element => { element.open = true })
  await page.$eval('[data-session-ui-delete-messages]', button => button.click())
  await page.waitForSelector('[data-select-row^="m"]'); await sleep(300)
}
const press = seq => page.$eval(`[data-select-row="m${seq}"]`, element => element.click())
const chosen = () => page.$$eval('[data-select-row][data-selected]', rows => rows.map(row => row.dataset.selectRow))
const summary = () => page.$eval('[data-deletion-summary]', element => element.textContent)
const confirm = async () => { await page.$eval('[data-deletion-delete]', button => button.click()); await page.waitForSelector('[data-confirm-dialog]') }

before(async () => {
  await fixture.start()
  for (const id of ['search', 'find', 'confirm', 'stale']) await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id })
  await say('search', 'Look up the survey')
  for (let index = 0; index < 70; index++) await say('find', index === 12 || index === 20 ? `Needle question ${index}` : `Short question ${index}`)
  for (const id of ['confirm', 'stale']) for (let index = 0; index < 4; index++) await say(id, `Short question ${index}`)
  page = await fixture.openApp()
  await page.setViewport({ width: 1440, height: 900 })
})
after(async () => {
  if (failures.length) console.error(failures.join('\n'))
  await fixture.cleanup()
  model.closeAllConnections(); await new Promise(done => model.close(done))
})

test('a search and the reply that answers it are chosen and deleted together', async () => {
  const rows = await history('search')
  assert.deepEqual(rows.map(row => row.role), ['user', 'model', 'tool', 'model', 'model'])
  const [asked, called, result, findings, answer] = rows.map(row => row.__meta.seq)
  await open('search'); await choose()
  for (const seq of [called, findings]) {
    await press(seq)
    assert.deepEqual(await chosen(), [`m${called}`, `m${findings}`])
    assert.match(await summary(), /^2 messages selected/)
    await press(seq); assert.deepEqual(await chosen(), [])
  }
  // A client that names only a part of it is refused.
  const partial = await remove('search', [called, result])
  assert.equal(partial.status, 409); assert.equal(partial.body.code, 'SELECTION_INCOMPLETE'); assert.equal((await history('search')).length, 5)
  await press(findings); await confirm()
  assert.match(await page.$eval('[data-confirm-dialog]', element => element.innerText), /Delete 2 messages\?/)
  await page.$$eval('[data-confirm-dialog] button', buttons => buttons.at(-1).click())
  await page.waitForFunction(() => !document.querySelector('[data-deletion-bar]'))
  assert.deepEqual((await history('search')).map(row => row.__meta.seq), [asked, answer])
})

test('Find over the whole Session searches a rewritten history again and keeps the query', async () => {
  const rows = await history('find'), early = seqOf(rows, 'Needle question 12'), late = seqOf(rows, 'Needle question 20')
  await open('find')
  await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control')
  await page.waitForSelector('[data-chat-search] input'); await page.type('[data-chat-search] input', 'Needle')
  await page.waitForSelector('[data-chat-search-note] button'); await page.$eval('[data-chat-search-note] button', button => button.click())
  const reads = count => page.waitForFunction(count => document.querySelector('[data-chat-search] [data-chat-search-count]').textContent === count, { timeout: 8000 }, count)
    .catch(async error => { throw new Error(`expected ${count}, got ` + await page.$eval('[data-chat-search]', element => element.innerText), { cause: error }) })
  await reads('1/2')
  const finds = await page.evaluate(() => window.finds)
  await say('find', 'One more question'); await sleep(500)
  assert.equal(await page.evaluate(() => window.finds), finds, 'a new message searches nothing again')
  // The current match goes; the one before it takes its place.
  assert.equal((await remove('find', [late])).status, 200)
  await reads('1/1')
  await page.waitForFunction(seq => document.querySelector(`[data-chat-message-anchor-key="seq-local-${seq}"]`), {}, early)
  // Another message goes: the reader's match and place stay.
  const top = () => page.$eval(`[data-chat-message-anchor-key="seq-local-${early}"]`, element => Math.round(element.getBoundingClientRect().top))
  await sleep(500); const place = await top()
  assert.equal((await remove('find', [seqOf(rows, 'Short question 60')])).status, 200)
  await sleep(1000); await reads('1/1'); assert.equal(await top(), place)
  assert.equal((await remove('find', [early])).status, 200)
  await reads('0/0')
  assert.equal(await page.$eval('[data-chat-search] input', input => input.value), 'Needle')
  assert.match(await page.$eval('[data-chat-search-note] [role="status"]', element => element.textContent), /No messages match/)
})

test('a rewrite closes the open confirmation and asks for a new choice', async () => {
  const rows = await history('confirm')
  await open('confirm'); await choose()
  await press(seqOf(rows, 'Short question 1')); await confirm()
  await page.evaluate(() => {
    window.titles = []
    new MutationObserver(() => { const text = document.querySelector('[data-confirm-dialog]')?.innerText; if (text) window.titles.push(text) }).observe(document.body, { subtree: true, childList: true, characterData: true })
  })
  assert.equal((await remove('confirm', [seqOf(rows, 'Short question 3')])).status, 200)
  await page.waitForFunction(() => document.querySelector('[data-deletion-note]')?.textContent.includes('Choose the messages again'), { timeout: 8000 })
  await page.waitForFunction(() => !document.querySelector('[data-confirm-dialog]'), { timeout: 3000 })
  assert.deepEqual(await page.evaluate(() => window.titles.filter(text => text.includes('Delete 0'))), [])
  assert.deepEqual(await page.evaluate(() => window.deletions), [])
  assert.deepEqual(await chosen(), [])
})

test('nothing can be chosen or deleted until the rewritten history is on screen', async () => {
  const rows = await history('stale'), gone = seqOf(rows, 'Short question 3'), kept = seqOf(rows, 'Short question 1')
  await open('stale'); await choose()
  await press(kept)
  await page.evaluate(() => { window.holdHistory = true })
  assert.equal((await remove('stale', [gone])).status, 200)
  await page.waitForFunction(() => document.querySelector('[data-deletion-note]')?.textContent.includes('Choose the messages again') && window.held.length)
  assert(await page.$(`[data-select-row="m${gone}"]`), 'the earlier history is still on screen')
  await press(kept)
  assert.deepEqual(await chosen(), []); assert.equal(await page.$eval('[data-deletion-delete]', button => button.disabled), true)
  await page.evaluate(() => { window.holdHistory = false; for (const done of window.held) done() })
  await page.waitForFunction(seq => !document.querySelector(`[data-select-row="m${seq}"]`), {}, gone)
  await press(kept); assert.deepEqual(await chosen(), [`m${kept}`])
  await confirm(); await page.$$eval('[data-confirm-dialog] button', buttons => buttons.at(-1).click())
  await page.waitForFunction(() => !document.querySelector('[data-deletion-bar]'))
  assert(!(await history('stale')).some(row => row.__meta.seq === kept))
})
