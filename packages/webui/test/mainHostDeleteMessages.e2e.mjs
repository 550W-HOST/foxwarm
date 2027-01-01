// Choosing messages to delete in the Chat, on a real Main: single rows, a Shift range, everything
// after a row (also rows that aren't mounted), tool calls with their results, a running Session, a
// history rewritten meanwhile, and leaving with the draft, the view and the reading place kept.
// Deleted messages are missing from the provider's next request, and stay missing from the
// conversation, its search and its turn list after a reload, a restart and a compaction across the
// gap, while recall still reads them.
//
// FOXWARM_SCREENSHOT_DIR keeps screenshots of desktop and phone, light and dark, in both languages.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'

const fixture = await createHostFixture('delete-messages')
const shots = process.env.FOXWARM_SCREENSHOT_DIR
if (shots) await mkdir(shots, { recursive: true })
const failures = [], requests = []
let release = null
let releaseEarly = false
const releaseModel = () => { if (release) release(); else releaseEarly = true }
const turns = [
  ['Which regions changed in the second survey?', { summary: 'Compare the two editions', command: 'printf "north 412 418\\nsouth 390 390\\neast 275 281\\n"' }, 'North and East changed. South kept its total:\n\n| Region | First | Second |\n| --- | --- | --- |\n| North | 412 | 418 |\n| South | 390 | 390 |\n| East | 275 | 281 |'],
  ['Draft a short note about it for the team.', null, 'Here is a draft:\n\n> The second survey counts late answers. North gains 6 and East gains 6; South is unchanged. Details are in [the table](https://example.com/table).'],
  ['WRONG-TURN: publish the first edition instead.', { summary: 'Look for the first edition', command: 'printf "first-edition.csv\\n"' }, 'WRONG-ANSWER: I found the first edition and prepared it for publishing.'],
  ['No, keep the second edition. Check the totals again.', { summary: 'Add up the second edition', command: 'printf "1089\\n"' }, 'The second edition adds up to 1,089, which matches the printed table.'],
  ['Good. What is left to do?', { summary: 'List the open items', command: 'echo note.md' }, 'Two things are left: send the note, and archive the first edition.'],
]
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const { input } = JSON.parse(raw)
    requests.push(input)
    const last = input.findLastIndex(row => row.role === 'user')
    const text = JSON.stringify(input[last]), step = input.slice(last).filter(row => row.type === 'function_call_output').length
    const say = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
    const call = (name, args) => [{ type: 'function_call', call_id: `call-${requests.length}`, name, arguments: JSON.stringify(args) }]
    const turn = turns.find(([question]) => text.includes(question))
    const compact = text.match(/messages (\d+) to (\d+)/)
    let output
    if (turn) output = turn[1] && !step ? call('exec', turn[1]) : say(turn[2])
    else if (compact) output = step ? say('Summed up.') : call('submit_compact_plan', { inContext: true, replaceAsBlocks: [{ level: 1, sourceKind: 'message', sourceStart: +compact[1], sourceEnd: +compact[2], summary: 'The survey questions were answered and the note was drafted.' }] })
    else if (text.includes('Check the appendix')) {
      await new Promise(done => {
        release = () => { release = null; done() }
        if (releaseEarly) { releaseEarly = false; release() }
      })
      output = say('The appendix is checked.')
    }
    else output = say('Nothing else for now.')
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'], contextLimit: 200000 } } }))

const route = id => '/api/sessions/' + id
const get = async path => { const result = await fixture.api('GET', path); assert.equal(result.status, 200, path + JSON.stringify(result.body)); return result.body }
const history = async id => (await get(route(id) + '/history')).messages
const version = async id => (await get(route(id) + '/state')).session.historyVersion
const idle = id => until(async () => { const { session } = await get(route(id) + '/state'); return !session.busy && !session.queueLength }, 'idle ' + id, 30000)
const say = async (id, text) => { const before = requests.length; assert((await fixture.api('POST', route(id) + '/message', { text })).status < 300); await until(() => requests.length > before, 'request for ' + text); await idle(id) }
const seqOf = (rows, text) => rows.find(row => JSON.stringify(row.parts).includes(text)).__meta.seq
const remove = async (id, messages, at) => fixture.api('POST', route(id) + '/history/delete', { messages, historyVersion: at ?? await version(id) })

let failed = false
try {
  await fixture.start()
  for (const id of ['work', 'long']) await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id })
  for (const [question] of turns) await say('work', question)
  for (let index = 0; index < 70; index++) await say('long', `Short question ${index}`)

  const page = await fixture.openApp()
  await page.setViewport({ width: 1440, height: 900 })
  const root = id => `[data-chat-session-id="${id}"]`
  const open = async (id, settings = {}) => {
    await page.evaluate(settings => { for (const [key, value] of Object.entries(settings)) localStorage.setItem(key, value) }, { foxwarm_timeline_view_v1: 'conversation', ...settings })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => window.foxwarmTest && !document.querySelector('[data-fox-splash]'))
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
    await page.waitForSelector(root(id) + ' [data-chat-timeline="committed"] [data-search-row]'); await sleep(300)
  }
  const openMenu = async () => {
    await page.$eval(':is([aria-label="Open session options"], [aria-label="打开会话选项"])', button => button.click())
    await page.waitForSelector('[data-session-ui-settings-menu]')
    await page.$eval('[data-session-ui-advanced]', element => { element.open = true; element.scrollIntoView() })
  }
  const choose = async () => {
    await openMenu()
    await page.$eval('[data-session-ui-delete-messages]', button => button.click())
    await page.waitForSelector('[data-deletion-bar]'); await page.waitForSelector('[data-select-row]:not([data-select-row=""])'); await sleep(300)
  }
  const row = seq => `[data-select-row="m${seq}"]`
  const press = async (selector, options) => {
    await page.waitForSelector(selector)
    // A reader's scroll starts with a wheel; without one the timeline keeps following its end.
    await page.$eval(selector, element => { element.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true })); element.scrollIntoView({ block: 'center', behavior: 'instant' }) })
    await sleep(120)
    const box = await page.$eval(selector, element => { const { x, y, height } = element.getBoundingClientRect(); return { x: x + 60, y: y + Math.min(height / 2, 20) } })
    if (options?.shift) await page.keyboard.down('Shift')
    await page.mouse.click(box.x, box.y)
    if (options?.shift) await page.keyboard.up('Shift')
  }
  const chosen = () => page.$$eval('[data-select-row][data-selected]', rows => rows.map(row => row.dataset.selectRow))
  const summary = () => page.$eval('[data-deletion-summary]', element => element.textContent)
  const text = () => page.$eval('[data-chat-timeline="committed"]', element => element.innerText)
  const closed = () => page.waitForFunction(() => !document.querySelector('[data-deletion-bar]'))
  const deleteChosen = async () => { await page.click('[data-deletion-delete]'); await page.waitForSelector('[data-confirm-dialog]'); await page.$$eval('[data-confirm-dialog] button', buttons => buttons.at(-1).click()) }

  let rows = await history('work')
  const wrong = seqOf(rows, 'WRONG-TURN'), wrongAnswer = seqOf(rows, 'WRONG-ANSWER'), table = seqOf(rows, '| Region |'), first = seqOf(rows, 'Which regions'), left = seqOf(rows, 'Two things are left')
  assert.equal(wrongAnswer, wrong + 3, 'question, call, result, answer')

  // The draft and the view survive, and nothing in a row answers a press.
  await open('work')
  await page.click('[role="textbox"][aria-label="Message"]'); await page.keyboard.type('unfinished draft')
  await choose()
  assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm_timeline_view_v1')), 'conversation')
  assert(!await page.$eval('[role="textbox"][aria-label="Message"]', element => element.checkVisibility()), 'the bar replaces the composer')
  assert.equal(await page.$eval('[data-deletion-delete]', button => button.disabled), true)
  await press(row(wrong + 1))
  assert.deepEqual(await chosen(), [`m${wrong + 1}`]); assert.match(await summary(), /^1 message selected · about [\d,]+ tokens$/)
  assert.equal(await page.$eval(row(wrong + 1), element => !!element.querySelector('[aria-expanded="true"]')), false, 'the card stays closed')
  await press(row(wrong + 1)); assert.deepEqual(await chosen(), [])
  // A range in either direction takes the call and its result between its ends.
  await press(row(wrongAnswer)); await press(row(wrong), { shift: true })
  assert.deepEqual(await chosen(), [wrong, wrong + 1, wrongAnswer].map(seq => 'm' + seq)); assert.match(await summary(), /^3 messages/)
  await page.click('[data-deletion-rest]')
  assert.match(await summary(), new RegExp(`^${rows.filter(row => row.__meta.seq >= wrong && row.role !== 'tool').length} messages`)); assert.equal(await page.$eval('[data-deletion-rest]', button => button.disabled), true)
  await page.keyboard.press('Escape'); await closed()
  assert.equal(await page.$eval('[role="textbox"][aria-label="Message"]', element => element.innerText.trim()), 'unfinished draft')
  assert.equal(await page.$('[data-select-row]'), null)

  // While a turn runs, choosing works and deleting waits; the server decides too.
  await choose(); await press(row(wrong))
  await fixture.api('POST', route('work') + '/message', { text: 'Check the appendix too.' })
  await page.waitForFunction(() => document.querySelector('[data-deletion-delete]').disabled && document.querySelector('[data-deletion-note]')?.textContent.includes('running'))
  assert.deepEqual(await chosen(), ['m' + wrong], 'a new message keeps the choice')
  const refused = await remove('work', [wrong]); assert.equal(refused.status, 409); assert.equal(refused.body.code, 'SESSION_RUNNING')
  releaseModel(); await idle('work')
  await page.waitForFunction(() => !document.querySelector('[data-deletion-delete]').disabled)

  // A rewrite meanwhile drops the choice.
  const stale = await version('work')
  assert.deepEqual((await remove('work', [seqOf(await history('work'), 'The appendix is checked')])).body.deleted, 1)
  await page.waitForFunction(() => document.querySelector('[data-deletion-note]')?.textContent.includes('Choose the messages again'))
  assert.deepEqual(await chosen(), [])
  const late = await remove('work', [wrong], stale); assert.equal(late.status, 409); assert.equal(late.body.code, 'HISTORY_CHANGED')
  assert.equal((await fixture.api('POST', route('work') + '/history/delete', { messages: [], historyVersion: 1 })).status, 400)

  // Deleting: gone here, from the next request and from every way to read the conversation.
  await press(row(wrong)); await press(row(wrongAnswer), { shift: true })
  assert.equal(await page.$('[data-deletion-note]'), null)
  await page.click('[data-deletion-delete]'); await page.waitForSelector('[data-confirm-dialog]')
  assert.match(await page.$eval('[data-confirm-dialog]', element => element.innerText), /Delete 3 messages\?[\s\S]*originals stay in the archive/)
  await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('[data-confirm-dialog]')); assert.equal((await chosen()).length, 3)
  await deleteChosen(); await closed()
  const gone = async label => {
    await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.innerText.includes('Two things are left'))
    await page.waitForFunction(() => !document.querySelector('[data-chat-timeline="committed"]').innerText.includes('WRONG-'), { timeout: 5000 }).catch(() => assert.fail(label + ': still shown'))
    const conversation = JSON.stringify([await get(route('work') + '/history/conversation'), await get(route('work') + `/history/conversation?aroundSeq=${table}`)])
    assert(!conversation.includes('WRONG-') && conversation.includes('| Region |'), label)
    assert(!JSON.stringify(await get(route('work') + '/history/turns')).includes('WRONG-'), label)
    assert.deepEqual((await get(route('work') + '/history/find?query=WRONG-&view=conversation')).matches, [], label)
  }
  await gone('after deleting')
  assert.deepEqual((await history('work')).filter(row => row.__meta.seq >= wrong && row.__meta.seq <= wrongAnswer), [])
  await say('work', 'Anything else?')
  assert(!JSON.stringify(requests.at(-1)).includes('WRONG-')); assert(JSON.stringify(requests.at(-1)).includes('late answers'))
  assert(!JSON.stringify(requests).includes('deletedRanges'))
  await open('work'); await gone('after a reload')
  await fixture.stop(); await fixture.start()
  await open('work'); await gone('after a restart')

  // A summary now spans the gap. Its originals come back when scrolling up, the deleted ones don't.
  await say('work', `Please sum up messages ${first} to ${seqOf(await history('work'), 'keep the second edition') + 3}.`)
  rows = await history('work')
  const block = rows.find(row => row.__meta.contextBlock)?.__meta.contextBlock
  assert(block && block.rawStartSeq <= wrong && block.rawEndSeq >= wrongAnswer, JSON.stringify(rows.map(row => row.__meta)))
  await open('work'); await page.$eval('.foxwarm-chat-messages', element => { element.scrollTop = 0; element.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true })) }); await sleep(400)
  assert((await text()).includes('Which regions changed')); await gone('after compacting')
  const expanded = JSON.stringify(await get(route('work') + `/context-blocks/${block.id}/expand`))
  assert(expanded.includes('Which regions changed') && !expanded.includes('WRONG-'), 'the opened summary')
  assert.equal((await get(route('work') + `/archive/messages/${wrong}`)).seq, wrong, 'the archive keeps it')

  if (shots) {
    const devices = [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }]]
    for (const [device, viewport] of devices) for (const scheme of ['light', 'dark']) for (const locale of ['en', 'zh-CN']) {
      await page.setViewport(viewport); await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }])
      await open('work', { foxwarm_locale_v1: locale })
      const shot = name => page.screenshot({ path: join(shots, `${name}-${device}-${scheme}-${locale}.png`), captureBeyondViewport: false })
      if (device === 'desktop') { await openMenu(); await sleep(200); await shot('0-menu'); await page.keyboard.press('Escape') }
      await choose(); await shot('1-empty')
      const left = seqOf(await history('work'), 'Good. What is left')
      await press(`[data-select-row="b${block.id}"]`); await press(row(left)); await press(row(left + 1)); await sleep(250); await shot('2-chosen')
      await page.click('[data-deletion-delete]'); await sleep(250); await shot('3-confirm'); await page.keyboard.press('Escape'); await sleep(150)
      await fixture.api('POST', route('work') + '/message', { text: 'Check the appendix too.' }); await page.waitForSelector('[data-deletion-note]'); await sleep(250); await shot('4-running')
      releaseModel(); await idle('work'); await sleep(200)
      const extra = (await history('work')).filter(row => row.__meta.seq > rows.at(-1).__meta.seq).map(row => row.__meta.seq)
      await remove('work', extra); await page.waitForSelector('[role="alert"][data-deletion-note]'); await sleep(200); await shot('5-changed')
    }
    await page.setViewport({ width: 1440, height: 900 }); await open('work', { foxwarm_locale_v1: 'en' })
  }

  // Deleting the summary takes the originals it stood for.
  await choose(); await press(`[data-select-row="b${block.id}"]`); await deleteChosen(); await closed()
  await page.waitForFunction(() => !document.querySelector('[data-chat-timeline="committed"]').innerText.includes('Which regions changed'))
  assert(!JSON.stringify(await get(route('work') + '/history/conversation')).includes('| Region |'))

  // Everything after a row reaches rows that aren't mounted. The reader comes back to their place.
  await open('long')
  await page.evaluate(() => { const element = document.querySelector('.foxwarm-chat-messages'); element.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, bubbles: true })); element.scrollTop = element.scrollHeight * .6 }); await sleep(500)
  const topRow = () => page.evaluate(() => { const top = document.querySelector('.foxwarm-chat-messages').getBoundingClientRect().top; return [...document.querySelectorAll('[data-chat-message-anchor-key]')].find(row => row.getBoundingClientRect().bottom > top + 90).dataset.chatMessageAnchorKey })
  const place = await topRow()
  await choose()
  await page.$eval('.foxwarm-chat-messages', element => { element.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, bubbles: true })); element.scrollTop = 0 }); await sleep(800)
  const firstRow = (await page.$$eval('[data-select-row^="m"]', rows => rows.map(row => row.dataset.selectRow)))[0]
  await press(`[data-select-row="${firstRow}"]`); await page.click('[data-deletion-rest]')
  const all = (await history('long')).filter(row => row.__meta.seq >= Number(firstRow.slice(1)))
  assert.match(await summary(), new RegExp(`^${all.length} messages`)); assert(all.length > await page.$$eval('[data-select-row]', rows => rows.length))
  await page.click('[data-deletion-cancel]'); await closed(); await sleep(500)
  assert.equal(await topRow(), place)
  await choose(); await page.waitForSelector(`[data-select-row="${place.replace('seq-local-', 'm')}"]`)
  await press(`[data-select-row="${place.replace('seq-local-', 'm')}"]`); await page.click('[data-deletion-rest]'); await deleteChosen(); await closed()
  assert.equal((await history('long')).at(-1).__meta.seq, Number(place.replace('seq-local-', '')) - 1, 'the conversation is back at an earlier step')
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'Chosen messages are deleted everywhere the conversation is read.' }))
} catch (error) {
  failed = true
  console.error(failures.join('\n') + '\nMain output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  releaseModel()
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
