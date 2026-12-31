import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import { screenshotDir } from './screenshots.mjs'

// Long tool output in the real Chat: which rows show, opening and closing it without moving the line
// being read, Find inside the part left out, copying, streamed arguments, and the phone limits.
// FOXWARM_WEBKIT=<Playwright WebKit module> runs the same checks in WebKit instead of Chromium.
// FOXWARM_SCREENSHOT_DIR=<dir> also saves screenshots.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
const webkit = process.env.FOXWARM_WEBKIT
let browser, server, fixtureUrl

const areas = ['跨月退款', '部分退款', '汇率换算', '重复回调', '手续费分摊', '优惠券抵扣', '发票合并', '余额冻结']
const testOutput = ['> ledger-service@3.8.0 test', '> node --test test/', ...Array.from({ length: 220 }, (_, index) => `\u001b[32m  ✔ ${areas[index % 8]}：第 ${index + 1} 组金额与流水一致\u001b[0m`), 'ℹ tests 221', 'ℹ pass 220', 'ℹ fail 1', '✖ 跨月退款：退款被记了两次', '    at postRefund (src/refund.js:142:12)'].join('\n')
const rowsOutput = Array.from({ length: 2400 }, (_, index) => `R${String(index + 1).padStart(5, '0')} ${index === 1287 ? '差额' : '一致'}`).join('\n')
const numbered = (count, word) => Array.from({ length: count }, (_, index) => `${word} ${index + 1}`).join('\n')
const source = (count, body) => Array.from({ length: count }, (_, index) => `export function entry${index + 1}(row) {\n${body(index + 1)}\n}`).join('\n')
const cards = [
  ['tests', 'exec', { summary: '运行全部测试', command: 'npm test' }, { output: testOutput }],
  ['rows', 'run_script', { summary: '逐笔核对 12 月流水', code: 'return check()' }, { output: rowsOutput }],
  ['edit', 'edit', { filePath: 'src/refund.js', oldText: source(60, n => `  return ledger.append(row, ${n})`), newText: source(60, n => `  const key = row.refundId + ${n}\n  return ledger.once(key, row)`) }, { output: 'ok' }],
  ['write', 'write', { filePath: 'src/months.txt', content: numbered(120, 'month') }, { output: 'ok' }],
  ['read', 'read', { filePath: 'src/ledger.js' }, { content: source(80, n => `  return ${n} // 对账`) }],
  ['command', 'exec', { summary: '长命令', command: numbered(90, 'echo step') }, { output: 'done' }],
  ['line', 'exec', { summary: '一行很长', command: 'cat bundle.js' }, { output: 'x'.repeat(24000) + 'END' }],
  ['forty', 'exec', { summary: '四十行', command: 'seq 40' }, { output: numbered(40, 'row') }],
  ['more', 'exec', { summary: '四十一行', command: 'seq 41' }, { output: numbered(41, 'row') }],
  ['write40', 'write', { filePath: 'src/forty.txt', content: numbered(40, 'plain') }, { output: 'ok' }],
  ['words', 'read', { filePath: 'src/words.js' }, { content: `const a = "${'word '.repeat(3000)}HIDDENTAIL";` }],
  ['wide', 'exec', { summary: '每行都很长', command: 'cat wide.log' }, { output: Array.from({ length: 60 }, (_, index) => `LINE${100 + index} ${'w'.repeat(95)}`).join('\n') }],
]
const lines = (count, line) => Array.from({ length: count }, (_, index) => line(index + 1)).join('\n')
const more = [
  ['seekExec', 'exec', { summary: '长行', command: 'cat long.log' }, { output: `${'hello '.repeat(2000)}EXECHIT${' more'.repeat(2000)}` }],
  ['seekWrite', 'write', { filePath: 'long.txt', content: `${'hello '.repeat(2000)}WRITEHIT${' more'.repeat(2000)}` }, { output: 'ok' }],
  ['seekRaw', 'read', { filePath: 'raw.txt' }, { content: `${'z'.repeat(10000)}RAWHIT${'z'.repeat(10000)}` }],
  ['rawWrite', 'write', { filePath: 'raw.txt', content: 'z'.repeat(20000) }, { output: 'ok' }],
  ['indent', 'edit', { filePath: 'indent.js', oldText: lines(180, n => `    codeRow${n}();`), newText: lines(180, n => `codeRow${n}();`) }, { output: 'ok' }],
  ['words65', 'read', { filePath: 'words.txt' }, { content: `${'w'.repeat(85)} `.repeat(65) }],
  ['kana', 'read', { filePath: 'kana.txt' }, { content: '中文にほんご한국어'.repeat(400) }],
  ['kanaLong', 'read', { filePath: 'kana-long.txt' }, { content: '中文にほんご한국어'.repeat(900) }],
  ['family', 'read', { filePath: 'family.txt' }, { content: '👨‍👩‍👦'.repeat(9000) }],
  ['blank', 'read', { filePath: 'blank.txt' }, { content: '\n'.repeat(60) }],
]
// Far enough from the end to have its last rows at the top of the view.
cards.splice(2, 0, ...cards.splice(-1))

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the long output browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const entry = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    import { activityRow, conversationKey, conversationResponse, conversationTail, createConversationStore, detailMessage, textRow, userRow } from './test/conversationFixture.mjs'
    const params = new URLSearchParams(location.search), id = 'fixture/long-output'
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.foxwarm', colorMode: params.get('mode') || 'light' })
    const cards = params.has('more') ? ${JSON.stringify(more)} : ${JSON.stringify(cards)}
    let seq = 0
    const row = (role, parts) => { seq += 1; return { role, parts, __meta: { seq, timestamp: 1765000000000 + seq * 1000 } } }
    const reply = text => row('model', [{ text }])
    const messages = [row('user', [{ text: '修好跨月退款重复入账的问题。' }]), reply('先看看现状。\\n\\n'.repeat(12))]
    for (const [name, tool, args, response] of cards) messages.push(
      row('model', [{ functionCall: { id: name, name: tool, args } }]),
      row('tool', [{ functionResponse: { tool_use_id: name, name: tool, response } }]),
      reply('下一步。'))
    messages.push(reply('改好了。\\n\\n'.repeat(12)))
    const display = [userRow(1, messages[0].__meta.timestamp, messages[0].parts[0].text)], details = {}
    messages.slice(1).forEach(message => {
      const { seq, timestamp } = message.__meta
      if (message.parts[0].text) display.push(textRow(seq, timestamp, 0, message.parts[0]))
      if (!message.parts[0].functionCall) return
      display.push(activityRow({ seq, lastSeq: seq + 1, timestamp, activity: { called: 1, created: 0, sent: 0, received: 0, detailCount: 2, pendingRequests: 0, missingRequests: 0, usage: null } }))
      details[conversationKey(seq, 0, 'activity')] = [message, messages[seq]].map(item => detailMessage(item.__meta.seq, item.__meta.timestamp, item.role, item.parts))
    })
    const session = { id, busy: params.has('live'), runtimeState: { state: params.has('live') ? 'requesting-model' : 'idle', busy: params.has('live'), queueLength: 0 }, queueLength: 0, messageCount: messages.length, latestMessageSeq: seq, historyVersion: 1 }
    const store = createConversationStore(display, { details, version: 1, latestSeq: seq })
    window.requests = 0
    window.fetch = async input => {
      const url = new URL(String(input), location.href)
      if (url.pathname.includes('/history')) window.requests += 1
      if (url.pathname.includes('/history/conversation')) return conversationResponse(url, store, () => conversationTail({ ...session }, { isEmpty: false, latestUserInputAt: messages[0].__meta.timestamp }))
      if (url.pathname.endsWith('/history')) return Response.json({ session, messages, queuedMessages: [], queueLength: 0, historyVersion: 1, latestSeq: seq, nextMessageSeq: seq + 1, historyComplete: true })
      if (url.pathname.endsWith('/models')) return Response.json({ models: [] })
      return Response.json(url.pathname.endsWith('/asr/status') ? { configured: false, available: false } : {})
    }
    window.WebSocket = class Socket {
      static CLOSED = 3
      constructor() { window.socket = this; this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = 3 }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { [id]: id } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.stream = (sequence, toolCalls) => window.socket.emit({ type: 'model-stream-snapshot', sessionId: id, draft: { streamId: 'live', iteration: 2, sequence, startedAt: Date.now(), llmRequestId: 'live', reasoning: '', text: '', toolCalls } })
    const scroller = () => document.querySelector('.foxwarm-chat-messages')
    // The card of a call: found by its place, since cards keep the order of the calls.
    window.card = name => [...document.querySelectorAll('[data-chat-timeline="committed"] .foxwarm-tool-card')][cards.findIndex(item => item[0] === name)]
    window.outputOf = name => window.card(name).querySelector('[data-search-surface="response"]')
    window.rangeOf = (element, text) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.data.indexOf(text)
        if (at < 0 || getComputedStyle(node.parentElement).visibility === 'hidden' || node.parentElement.closest('[data-search-exclude]')) continue
        const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + text.length)
        return range
      }
      return null
    }
    window.topOf = (name, text) => { const range = window.rangeOf(window.card(name), text); return range && Math.round(range.getBoundingClientRect().top) }
    // What copying the whole card gives.
    window.copied = name => { const selection = getSelection(); selection.selectAllChildren(window.card(name)); const text = selection.toString(); selection.removeAllRanges(); return text }
    window.bring = (name, at = 0.3) => { const view = scroller(), rect = window.card(name).getBoundingClientRect(); view.scrollTop += rect.top - view.getBoundingClientRect().top - view.clientHeight * at }
    window.found = () => {
      const range = [...CSS.highlights].filter(([key]) => key.includes('search')).flatMap(([, highlight]) => [...highlight])[0]
      if (!range?.startContainer.isConnected) return null
      const rect = range.getBoundingClientRect(), card = range.startContainer.parentElement.closest('.foxwarm-tool-card')
      const hit = document.elementFromPoint(rect.left + 2, rect.top + rect.height / 2)
      return { text: range.toString(), line: range.startContainer.parentElement.textContent.slice(0, 200), top: Math.round(rect.top), painted: !!hit && !!card?.contains(hit), limited: !!card?.querySelector('[data-output-limited]:not([data-output-limited="none"])') }
    }
    setLocalePreference('zh-CN').then(() => createRoot(document.getElementById('root')).render(<Chat sessionId={id} canonicalSessionId={id} sessionDisplayName="对账服务" timelineView={params.get('view') || 'detailed'} isMobile={params.has('phone')} fullWidth />))
  `
  const bundle = await build({ stdin: { contents: entry, resolveDir: webui, sourcefile: 'chat-long-output-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'es2022', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script></body></html>`
  server = createServer((_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(html) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = webkit ? await (await import(webkit)).webkit.launch()
    : await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(check, label) {
  for (let step = 0; step < 100; step += 1) { const value = await check(); if (value) return value; await pause(50) }
  assert.fail('Timed out: ' + label)
}

/** Opens the Chat with animations off, so every position is final right after a click. */
async function open({ view = 'detailed', phone = false, mode = 'light', live = false, more = false } = {}) {
  const size = phone ? { width: 390, height: 844 } : { width: 1200, height: 900 }
  let page
  if (webkit) page = await (await browser.newContext({ viewport: size, hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage()
  else {
    page = await browser.newPage()
    await page.setViewport({ ...size, isMobile: phone, hasTouch: phone })
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
  }
  await page.goto(`${fixtureUrl}/?view=${view}&mode=${mode}${phone ? '&phone' : ''}${live ? '&live' : ''}${more ? '&more' : ''}`, { waitUntil: 'load' })
  await until(() => page.evaluate(() => document.querySelector('[data-chat-timeline]')?.textContent.includes('改好了') && window.socket?.readyState === 1), 'the Chat')
  await pause(300)
  // The first rows are only in the page once the reader has been at the top.
  await until(() => page.evaluate(() => { document.querySelector('.foxwarm-chat-messages').scrollTop = 0; return document.querySelector('[data-chat-timeline="committed"]').textContent.includes('修好跨月退款') }), 'the first rows')
  await pause(200); await page.evaluate(() => { document.querySelector('.foxwarm-chat-messages').scrollTop = 1e9 }); await pause(200)
  return page
}
/** Opens a call's card and brings it into view. */
async function openCard(page, name) {
  await page.evaluate(name => window.bring(name), name)
  await page.evaluate(name => window.card(name).querySelector('.foxwarm-tool-header-toggle').click(), name)
  await pause(150)
}
const press = (page, name, selector, last = false) => page.evaluate((args) => { const all = [...window.card(args.name).querySelectorAll(args.selector)].filter(item => item.getClientRects().length); all.at(args.last ? -1 : 0).click() }, { name, selector, last }).then(() => pause(150))
const topOf = (page, name, text) => page.evaluate(args => window.topOf(args.name, args.text), { name, text })
const copied = (page, name) => page.evaluate(name => window.copied(name), name)
const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) <= 2, `${message}: ${actual} instead of ${expected}`)
const gaps = (page, name) => page.evaluate(name => [...window.card(name).querySelectorAll('[data-output-gap]')].filter(gap => gap.getClientRects().length).map(gap => gap.textContent), name)
const height = (page, name) => page.evaluate(name => Math.round(window.outputOf(name).getBoundingClientRect().height), name)
const shot = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, `${webkit ? 'webkit-' : ''}${name}.png`), ...(webkit ? {} : { captureBeyondViewport: false }) }) }

test('results keep their start and end, files, arguments and diffs their start', async () => {
  const page = await open()
  for (const name of cards.map(card => card[0])) await openCard(page, name)
  assert.deepEqual(await gaps(page, 'tests'), ['省略 203 行显示全部'])
  assert.deepEqual(await gaps(page, 'rows'), ['省略 2,376 行显示全部'])
  assert.deepEqual(await gaps(page, 'forty'), [])
  assert.deepEqual(await gaps(page, 'more'), ['省略 17 行显示全部'])
  assert.deepEqual(await gaps(page, 'line'), ['省略 1 行显示全部'], 'one very long line is limited too')
  for (const name of ['edit', 'write', 'read', 'command']) {
    const [gap, ...rest] = await gaps(page, name)
    assert.match(gap, /^省略 \d+ 行显示全部$/, name); assert.deepEqual(rest, [])
  }
  assert.deepEqual(await gaps(page, 'write40'), [], 'the file name and the frame are not content')
  // Copying gives what shows and nothing of the rest.
  const tests = await copied(page, 'tests')
  for (const text of ['ledger-service@3.8.0', '第 6 组', '第 210 组', '退款被记了两次', 'refund.js:142']) assert.ok(tests.includes(text), text)
  for (const text of ['第 7 组', '第 209 组', '显示全部']) assert.ok(!tests.includes(text), text)
  assert.ok((await copied(page, 'line')).includes('END'))
  for (const [name, shown, left] of [['write', 'month 20', 'month 30'], ['read', 'entry5(', 'entry12('], ['command', 'echo step 20', 'echo step 30'], ['edit', 'entry3(', 'entry20(']]) {
    const text = await copied(page, name)
    assert.ok(text.includes(shown), `${name} shows ${shown}`); assert.ok(!text.includes(left), `${name} leaves out ${left}`)
  }
  // The same height whatever the length, and no scrolling inside a card.
  for (const name of ['tests', 'rows']) assert.ok(await height(page, name) < 480, `${name} is ${await height(page, name)} px`)
  await page.evaluate(() => [...window.card('edit').querySelectorAll('button')].find(button => button.textContent.includes('分栏')).click()); await pause(150)
  const columns = () => page.evaluate(() => [...window.card('edit').querySelectorAll('.foxwarm-diff-preview .grid > div')].map(column => Math.round(column.getBoundingClientRect().height)))
  assert.equal((await columns()).length, 2, 'the split diff')
  assert.equal((await gaps(page, 'edit')).length, 1)
  assert.equal(await topOf(page, 'edit', 'entry20('), null)
  assert.ok(await topOf(page, 'edit', 'entry6('))
  assert.equal(await topOf(page, 'edit', 'entry7('), null)
  await page.evaluate(() => window.bring('edit', 0.05)); await pause(200); await shot(page, 'limited-split')
  const scrolling = () => page.evaluate(() => [...document.querySelectorAll('.foxwarm-tool-card *')].filter(item => /auto|scroll/.test(getComputedStyle(item).overflowY) && item.scrollHeight > item.clientHeight + 1).map(item => item.className))
  assert.deepEqual(await scrolling(), [])
  await press(page, 'edit', '[data-output-gap]')
  assert.ok(await topOf(page, 'edit', 'entry60('), 'the split diff opens to its end')
  assert.deepEqual(await scrolling(), [])
  await press(page, 'edit', '[data-output-collapse]')
  await page.evaluate(() => [...window.card('edit').querySelectorAll('button')].find(button => button.textContent.includes('合并')).click()); await pause(150)
  for (const name of ['tests', 'edit', 'read']) { await page.evaluate(name => window.bring(name, 0.05), name); await pause(200); await shot(page, `limited-${name}`) }
  await page.close()
})

test('opening and closing keep the line being read', async () => {
  const page = await open()
  for (const name of ['tests', 'write']) {
    const [first, late, end] = name === 'tests' ? ['第 5 组', '第 120 组', 'refund.js:142'] : ['month 20', 'month 70', 'month 120']
    await openCard(page, name)
    const start = await topOf(page, name, first)
    await press(page, name, '[data-output-gap]')
    near(await topOf(page, name, first), start, `${name} opens below the start`)
    assert.deepEqual(await gaps(page, name), [])
    // The Collapse button floats above the composer all the way.
    const button = () => page.evaluate(name => { const rect = window.card(name).querySelector('[data-output-collapse]').getBoundingClientRect(); const composer = document.querySelector('.foxwarm-chat-composer').getBoundingClientRect(); return { bottom: rect.bottom, composer: composer.top } }, name)
    const floating = await button()
    assert.ok(floating.bottom <= floating.composer, JSON.stringify(floating))
    if (name === 'tests') await shot(page, 'opened')
    // At the start: closing moves nothing.
    await press(page, name, '[data-output-collapse]')
    near(await topOf(page, name, first), start, `${name} closes at the start`)
    // In the middle: the place it was left out comes into the upper part of the view.
    await press(page, name, '[data-output-gap]')
    const scrollTo = text => page.evaluate(({ name, text }) => { const view = document.querySelector('.foxwarm-chat-messages'); view.scrollTop += window.topOf(name, text) - 300 }, { name, text })
    await scrollTo(late); await pause(200)
    await press(page, name, '[data-output-collapse]')
    const gap = await page.evaluate(name => { const view = document.querySelector('.foxwarm-chat-messages').getBoundingClientRect(); return ([...window.card(name).querySelectorAll('[data-output-gap]')].find(item => item.getClientRects().length).getBoundingClientRect().top - view.top) / view.height }, name)
    assert.ok(gap > 0.1 && gap < 0.5, `${name} left-out place at ${gap}`)
    // At the end: the end stays.
    await press(page, name, '[data-output-gap]')
    await scrollTo(end); await pause(200)
    if (name === 'tests') {
      const before = await topOf(page, name, end)
      await press(page, name, '[data-output-collapse]')
      near(await topOf(page, name, end), before, 'the last line stays')
      // Only the first of the rows kept at the end are in view.
      await press(page, name, '[data-output-gap]')
      await page.evaluate(() => { document.querySelector('.foxwarm-chat-messages').scrollTop += window.topOf('tests', '第 210 组') - 640 }); await pause(200)
      assert.ok(await topOf(page, name, end) > await page.evaluate(() => document.querySelector('.foxwarm-chat-composer').getBoundingClientRect().top))
      await press(page, name, '[data-output-collapse]')
      near(await topOf(page, name, '第 210 组'), 640, 'a kept line in view stays')
    } else {
      const cardEnd = () => page.evaluate(name => Math.round(window.card(name).getBoundingClientRect().bottom), name)
      const before = await cardEnd()
      await press(page, name, '[data-output-collapse]')
      near(await cardEnd(), before, `${name} closes at the end`)
    }
  }
  await page.close()
})

test('Find shows a match in the part left out with three rows around it, without opening the output', async () => {
  const page = await open()
  const find = async query => {
    if (!await page.evaluate(() => !!document.querySelector('[data-chat-search] input'))) {
      await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control')
      await until(() => page.evaluate(() => !!document.querySelector('[data-chat-search] input')), 'Find')
    }
    await page.focus('[data-chat-search] input')
    await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control')
    await page.keyboard.type(query)
    return next(query)
  }
  const found = async text => { await pause(250); return until(async () => { const value = await page.evaluate(() => window.found()); return value?.text === text && value.painted && value }, `${text} in view: ${JSON.stringify(await page.evaluate(() => window.found()))}`) }
  const next = text => found(text)
  const around = (name, texts) => Promise.all(texts.map(text => topOf(page, name, text)))

  // In the middle of 2,400 rows.
  assert.equal((await find('R01288')).limited, true)
  let tops = await around('rows', ['R00001', 'R01284', 'R01285', 'R01291', 'R01292', 'R02400'])
  assert.deepEqual(tops.map(top => top !== null), [true, false, true, true, false, true])
  assert.equal((await gaps(page, 'rows')).length, 2)
  await shot(page, 'find-rows')
  // Opening it from the lower bar keeps the match where it is, still marked.
  const { top } = await page.evaluate(() => window.found())
  await press(page, 'rows', '[data-output-gap]', true)
  near((await found('R01288')).top, top, 'the match stays while the output opens')
  await press(page, 'rows', '[data-output-collapse]')

  // Several matches in one output: each step shows the next one and leaves out the last.
  await find('跨月退款：第')
  const seen = []
  for (let step = 0; step < 30; step += 1) {
    const value = await found('跨月退款：第')
    seen.push(Number(/第 (\d+) 组/.exec(await page.evaluate(() => { const range = [...CSS.highlights].filter(([key]) => key.includes('search')).flatMap(([, highlight]) => [...highlight])[0]; return range.startContainer.data.slice(range.startOffset, range.startOffset + 20) }))?.[1]))
    assert.equal(value.limited, true)
    if (seen.length > 1 && seen.length < 6) assert.ok((await gaps(page, 'tests')).length <= 2)
    await page.keyboard.press('Enter')
    if (seen.length === 28) break
  }
  const steps = new Set(seen.slice(1).map((value, index) => value - seen[index]).filter(value => value !== 216 && value !== -216))
  assert.equal(steps.size, 1, `every step goes one match on: ${seen}`)
  assert.equal(Math.abs([...steps][0]), 8)

  // In a diff, long arguments and a file, each only showing its start.
  for (const [query, name, hidden] of [['row.refundId + 44', 'edit', 'entry30('], ['month 77', 'write', 'month 60'], ['echo step 71', 'command', 'echo step 50'], ['return 55 // 对账', 'read', 'entry40(']]) {
    const value = await find(query)
    assert.equal(value.limited, true, name)
    assert.equal(await topOf(page, name, hidden), null, `${name} still leaves out ${hidden}`)
    assert.equal((await gaps(page, name)).length, 2, name)
    if (name === 'edit') await shot(page, 'find-diff')
    const before = value.top
    await press(page, name, '[data-output-gap]', true)
    near((await found(query)).top, before, `${name}: the match stays while it opens`)
  }
  // Next to the start, the match joins it: no bar for nothing.
  for (const query of ['month 23', 'month 24', 'month 25', 'month 26']) {
    await find(query)
    const [gap, ...rest] = await gaps(page, 'write')
    assert.match(gap, /^省略 9\d 行显示全部$/, query); assert.deepEqual(rest, [], query)
  }
  // Closing Find closes the cards it opened.
  await page.keyboard.press('Escape'); await pause(200)
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-search-total]').length), 0)
  await page.close()
})

test('Find marks a match inside a long line and in an indented diff where it shows', async () => {
  for (const [query, name] of [['EXECHIT', 'seekExec'], ['WRITEHIT', 'seekWrite'], ['RAWHIT', 'seekRaw'], ['codeRow120', 'indent']]) {
    const page = await open({ more: true })
    await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control'); await pause(200)
    // At once, like a paste: nothing was rendered for a shorter query before.
    await page.evaluate(query => { const input = document.querySelector('[data-chat-search] input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, query); input.dispatchEvent(new Event('input', { bubbles: true })) }, query)
    await pause(700)
    const state = await page.evaluate(({ query, name }) => ({ marked: window.found(), real: window.topOf(name, query), left: window.rangeOf(window.card(name), query)?.getBoundingClientRect().left }), { query, name })
    assert.equal(state.marked?.text, query, JSON.stringify(state))
    assert.ok(state.marked.painted && state.left < 1200, JSON.stringify(state))
    near(state.marked.top, state.real, query)
    await page.close()
  }
})

test('a line without spaces wraps in files, and the conversation never scrolls sideways', async () => {
  for (const phone of [false, true]) {
    const page = await open({ more: true, phone })
    for (const name of ['seekRaw', 'rawWrite']) {
      await openCard(page, name)
      const wide = () => page.evaluate(name => [document.querySelector('.foxwarm-chat-messages'), window.card(name).querySelector('[data-output-text] pre'), window.card(name)].map(element => element.scrollWidth - element.clientWidth), name)
      assert.ok((await wide()).every(value => value <= 1), `${name} ${await wide()}`)
      await press(page, name, '[data-output-gap]')
      assert.ok((await wide()).every(value => value <= 1), `${name} opened ${await wide()}`)
    }
    await page.close()
  }
})

test('the limit follows the rows on screen, whatever the characters', async () => {
  const page = await open({ more: true })
  const rows = name => page.evaluate(name => { const pre = window.outputOf(name).querySelector('pre'); return Math.round(pre.clientHeight / parseFloat(getComputedStyle(pre).lineHeight)) }, name)
  for (const name of ['words65', 'family', 'blank']) await openCard(page, name)
  for (const name of ['words65', 'family', 'blank']) {
    assert.equal((await gaps(page, name)).length, 1, name)
    near(await rows(name), 24, name)
  }
  assert.equal((await copied(page, 'family')).match(/(👨‍👩‍👦)+/u)[0].length % 8, 0, 'no family is split')
  // How wide these are depends on the fonts: about 40 and 90 rows, or 24 and 54 where they are missing.
  for (const [name, length] of [['kana', 3600], ['kanaLong', 8100]]) {
    await openCard(page, name)
    const limited = (await gaps(page, name)).length === 1, shown = await rows(name)
    if (limited) await press(page, name, '[data-output-gap]')
    const whole = await rows(name)
    assert.equal(await page.evaluate(name => window.outputOf(name).querySelector('pre').textContent.length, name), length, name)
    assert.equal(limited, whole > 40, `${name}: ${shown} rows shown of ${whole}`)
    if (limited) near(shown, 24, name)
  }
  // Old and new keep their own indentation, opened and side by side.
  await openCard(page, 'indent'); await press(page, 'indent', '[data-output-gap]')
  assert.ok(await page.evaluate(() => { const text = window.card('indent').querySelector('.foxwarm-diff-removed-line').textContent; return text.startsWith('    codeRow1();\n    codeRow2();') && text.trimEnd().endsWith('    codeRow180();') }))
  await page.close()
})

test('dragging across a long line that wraps copies only what shows', async () => {
  const page = await open()
  await openCard(page, 'words'); await page.evaluate(() => window.bring('words', 0.05)); await pause(200)
  const [x, y, endX, endY] = await page.evaluate(() => { const { left, top, bottom } = window.outputOf('words').getBoundingClientRect(); return [left + 4, top + 6, left + 10, bottom - 3] })
  await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(endX, endY, { steps: 12 }); await page.mouse.up()
  const { text, rows } = await page.evaluate(() => {
    const range = document.createRange(); range.selectNodeContents(window.outputOf('words').querySelector('pre'))
    return { text: getSelection().toString(), rows: new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size }
  })
  assert.ok(text.includes('a = "word') && !text.includes('HIDDENTAIL') && text.length < 5000, `${text.length} characters`)
  assert.ok(rows >= 20 && rows <= 24, `${rows} rows`)
  await page.close()
})

test('another width keeps the row being read in the end part in place', async () => {
  const page = await open()
  await openCard(page, 'wide')
  await page.evaluate(() => { const view = document.querySelector('.foxwarm-chat-messages'); view.scrollTop += window.topOf('wide', 'LINE155') - view.getBoundingClientRect().top - 2 }); await pause(300)
  const place = () => page.evaluate(() => window.topOf('wide', 'LINE155') - document.querySelector('.foxwarm-chat-messages').getBoundingClientRect().top)
  const start = await place()
  const resize = width => webkit ? page.setViewportSize({ width, height: 900 }) : page.setViewport({ width, height: 900 })
  for (const width of [800, 1200, 900, 1200]) {
    await resize(width); await pause(400)
    near(await place(), start, `at ${width} px`)
  }
  // Dragged there and back in small steps.
  for (const [from, to] of [[1200, 800], [800, 1200]]) {
    for (let width = from; width !== to; width += Math.sign(to - from) * 20) { await resize(width); await pause(20) }
    await resize(to); await pause(400)
    near(await place(), start, `dragged to ${to} px`)
  }
  await page.close()
})

test('from the keyboard, opening and closing hand the focus to each other without scrolling', async () => {
  const page = await open()
  await openCard(page, 'tests')
  const state = () => page.evaluate(() => ({ on: ['outputGap', 'outputCollapse'].find(name => name in document.activeElement.dataset), top: window.topOf('tests', '第 5 组') }))
  await page.evaluate(() => window.card('tests').querySelector('[data-output-gap]').focus({ preventScroll: true }))
  const { top } = await state()
  await page.keyboard.press('Enter'); await pause(250)
  assert.deepEqual(await state(), { on: 'outputCollapse', top })
  await page.keyboard.press('Space'); await pause(250)
  assert.deepEqual(await state(), { on: 'outputGap', top })
  await page.close()
})

test('the work for arguments still arriving does not grow with their length', async () => {
  const page = await open({ live: true })
  await page.evaluate(() => {
    window.work = 0
    for (const type of [Element, Range]) for (const name of ['getBoundingClientRect', 'getClientRects']) {
      const measure = type.prototype[name]
      type.prototype[name] = function () { window.work += 1; return measure.call(this) }
    }
    new MutationObserver(changes => { for (const change of changes) window.work += 1 + change.addedNodes.length + change.removedNodes.length }).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true })
  })
  let sequence = 0
  const update = async lines => {
    sequence += 1
    await page.evaluate(({ sequence, text }) => { window.work = 0; window.stream(sequence, [{ index: 0, id: 'live', name: 'write', arguments: text }]) }, { sequence, text: JSON.stringify({ filePath: 'src/live.txt', content: numbered(lines, 'live') }).slice(0, -2) })
    await pause(200)
    return page.evaluate(() => ({ work: window.work, nodes: [...document.querySelectorAll('.foxwarm-tool-card')].at(-1).querySelectorAll('*').length }))
  }
  await update(20)
  await page.evaluate(() => [...document.querySelectorAll('.foxwarm-tool-card')].at(-1).querySelector('.foxwarm-tool-header-toggle').click()); await pause(200)
  await update(99); const short = await update(100)
  await update(2999); const long = await update(3000)
  assert.ok(long.nodes <= short.nodes + 2 && long.work <= short.work + 20, JSON.stringify({ short, long }))
  await page.close()
})

test('an opened output stays open while its card is rendered anew, and a closed card starts limited', async () => {
  const page = await open({ live: true })
  const send = (sequence, lines, more = '') => page.evaluate(({ sequence, text }) => window.stream(sequence, [{ index: 0, id: 'live', name: 'write', arguments: text }]), { sequence, text: JSON.stringify({ filePath: 'src/live.txt', content: numbered(lines, 'live') }).slice(0, more ? undefined : -2) }).then(() => pause(200))
  const live = selector => page.evaluate(selector => { const item = [...document.querySelectorAll('.foxwarm-tool-card')].at(-1).querySelector(selector); item?.click(); return !!item }, selector).then(async value => { await pause(200); return value })
  const opened = () => page.evaluate(() => !![...document.querySelectorAll('.foxwarm-tool-card')].at(-1).querySelector('[data-output-collapse]'))
  await send(1, 60); await live('.foxwarm-tool-header-toggle'); await live('[data-output-gap]')
  assert.equal(await opened(), true)
  await send(2, 90); await send(3, 120, 'complete')
  assert.equal(await opened(), true, 'after more text and after the last of it')
  await live('.foxwarm-tool-header-toggle'); await live('.foxwarm-tool-header-toggle')
  assert.equal(await opened(), false)
  await page.close()
})

test('arguments still arriving keep the card at one height past the limit', async () => {
  const page = await open({ live: true })
  const draft = async (sequence, lines) => {
    await page.evaluate(args => window.stream(args.sequence, [{ index: 0, id: 'live', name: 'write', arguments: args.text }]), { sequence, text: JSON.stringify({ filePath: 'src/live.txt', content: numbered(lines, 'live') }).slice(0, -2) })
    await pause(150)
  }
  await draft(1, 20)
  await page.evaluate(() => [...document.querySelectorAll('.foxwarm-tool-card')].at(-1).querySelector('.foxwarm-tool-header-toggle').click())
  await pause(200)
  const liveHeight = () => page.evaluate(() => [...document.querySelectorAll('.foxwarm-tool-card')].at(-1).getBoundingClientRect().height)
  const heights = []
  for (const [index, lines] of [60, 61, 90, 200, 800].entries()) { await draft(index + 2, lines); heights.push(await liveHeight()) }
  assert.equal(new Set(heights).size, 1, String(heights))
  await page.close()
})

test('a phone shows 18 rows and has touch-sized bars', async () => {
  const page = await open({ phone: true })
  for (const name of ['tests', 'write']) await openCard(page, name)
  const tests = await copied(page, 'tests')
  assert.ok(tests.includes('第 4 组') && !tests.includes('第 5 组') && tests.includes('第 214 组') && !tests.includes('第 213 组'), tests)
  const write = await copied(page, 'write')
  assert.ok(write.includes('month 14') && !write.includes('month 20'))
  const bar = await page.evaluate(() => [...window.card('tests').querySelectorAll('[data-output-gap]')].find(item => item.getClientRects().length).getBoundingClientRect().height)
  assert.ok(bar >= 44, `bar ${bar}`)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.evaluate(() => window.bring('tests', 0.15)); await pause(200); await shot(page, 'phone')
  await press(page, 'tests', '[data-output-gap]')
  assert.ok(await page.evaluate(() => window.card('tests').querySelector('[data-output-collapse]').getBoundingClientRect().height) >= 44)
  await shot(page, 'phone-opened')
  await page.close()
})

test('Conversation opens the rest without loading and starts limited again after its Activity closes', async () => {
  const page = await open({ view: 'conversation' })
  const toggle = () => page.evaluate(() => document.querySelectorAll('[data-chat-timeline="committed"] [data-activity-toggle], [data-chat-timeline="committed"] .foxwarm-activity-toggle')[0]?.click() ?? [...document.querySelectorAll('[data-chat-timeline="committed"] button[aria-expanded]')][0].click())
  await toggle(); await until(() => page.evaluate(() => !!window.card('tests')), 'the Activity card')
  await page.evaluate(() => window.card('tests').querySelector('.foxwarm-tool-header-toggle').click()); await pause(200)
  assert.deepEqual(await gaps(page, 'tests'), ['省略 203 行显示全部'])
  const requests = await page.evaluate(() => window.requests)
  await press(page, 'tests', '[data-output-gap]')
  assert.ok(await topOf(page, 'tests', '第 120 组'))
  assert.equal(await page.evaluate(() => window.requests), requests)
  await toggle(); await pause(400); await toggle(); await until(() => page.evaluate(() => !!window.card('tests')), 'the Activity card again')
  await page.evaluate(() => { if (!window.card('tests').querySelector('.foxwarm-tool-expanded-content')) window.card('tests').querySelector('.foxwarm-tool-header-toggle').click() }); await pause(200)
  assert.deepEqual(await gaps(page, 'tests'), ['省略 203 行显示全部'])
  await page.close()
})

test('dark theme', { skip: !shots }, async () => {
  const page = await open({ mode: 'dark' })
  for (const name of ['tests', 'edit']) { await openCard(page, name); await page.evaluate(name => window.bring(name, 0.05), name); await pause(200); await shot(page, `limited-${name}-dark`) }
  await page.close()
})
