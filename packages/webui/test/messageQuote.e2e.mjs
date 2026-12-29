import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import { screenshotDir } from './screenshots.mjs'

// Real Chat over a scripted history: selected timeline text offers Quote beside it, quotes are
// chips in the composer that send as `<quote …>` text, and a quote leads back to its source.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
const DESKTOP = { width: 1200, height: 820 }
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const BAR = '[data-selection-action-bar]'
const CHIP = '[data-composer-quote-id]'
const EDITOR = '.foxwarm-chat-composer-textarea'
let browser, page, server, fixtureUrl
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the message quote browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import InlineComposerEditor from './src/components/InlineComposerEditor'
    import { setLocalePreference } from './src/i18n'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { activityRow, conversationKey, conversationResponse, conversationTail, createConversationStore, detailMessage, textRow, userRow } from './test/conversationFixture.mjs'
    const params = new URLSearchParams(location.search)
    const zh = params.get('locale') === 'zh-CN'
    initializeThemeRuntime()
    setThemeSelection({ themeId: params.get('themeId') || 'foxwarm.default', colorMode: params.get('theme') || 'light' })
    let seq = 100
    const row = (role, parts, meta = {}) => { seq++; return { role, parts, __meta: { seq, timestamp: 1765000000000 + seq * 7000, ...meta } } }
    const block = { role: 'model', parts: [{ text: '[CTX-BLOCK L1 B#12 raw#1-#100] The billing work moved to the new proration rules and the old job was removed.' }], __meta: { contextBlock: { id: 12, level: 1, rawStartSeq: 1, rawEndSeq: 100 }, timestamp: 1765000000000 } }
    const filler = Array.from({ length: 36 }, (_, index) => row(index % 2 ? 'model' : 'user', [{ text: 'Filler ' + index + '\\n\\n' + 'Readable paragraph. '.repeat(20) }]))
    const messages = [block, ...filler,
      row('user', [{ text: zh ? '这个月的账单为什么多了 12 元？' : 'Why did this month\\'s invoice go up by $12?' }]),
      row('model', [{ functionCall: { id: 'call-a', name: 'exec', args: { command: 'grep proration billing.log', summary: 'Look up the proration' } } }]),
      row('tool', [{ functionResponse: { tool_use_id: 'call-a', name: 'exec', response: { output: 'TOOL-OUTPUT prorated 12.00 for seat 9' } } }]),
      row('model', [{ text: zh ? '6 月 9 日新增了一个席位，按比例计费。\\n\\n- 剩余 **21 天**，约 12 元。\\n- 下个月起按整月计费。\\n\\n如果这个席位是误加的，今天移除可以全额退回。' : 'A seat was added on **June 9**, so the rest of the month was prorated.\\n\\n- 21 of 30 days, about $12.\\n- From next month it is billed in full, by $c = s \\\\cdot d$ and \\\\(c = s \\\\cdot d\\\\).\\n\\nIf the seat was added by mistake, removing it today refunds the full amount.' }]),
      row('user', [{ text: zh ? '<quote msg="140">如果这个席位是误加的，今天移除可以全额退回。</quote>\\n是误加的，请移除。\\n<quote block="B#12">旧任务已移除</quote>\\n这个还需要处理吗？' : '<quote msg="140">If the seat was added by mistake, removing it today refunds the full amount.</quote>\\nIt was a mistake, please remove it.\\n<quote block="B#12">the old job was removed</quote>\\nDoes this still need anything?\\n<quote msg="7">GONE-SOURCE ' + 'long excerpt '.repeat(60) + '</quote>\\n<quote msg="x">LOOKALIKE</quote>' }]),
      row('model', [{ text: zh ? '好的，已移除。旧任务不需要再处理。' : 'Done, the seat is removed. The old job needs nothing else.' }]),
      { role: 'user', parts: [{ text: 'UNSAVED-ROW' }], __meta: { timestamp: 1765001500000 } }]
    // History that ends with a tool result: no reply came, or none yet.
    if (params.get('until')) messages.splice(messages.findIndex(message => message.__meta.seq === Number(params.get('until'))) + 1)
    const queuedMessages = params.get('clean') ? [] : [{ role: 'user', parts: [{ text: 'QUEUED-ROW' }], __meta: { queuedPreview: true, queueType: 'user', clientMessageId: 'queued-1', timestamp: 1765001600000 } }]
    // Loaded, but Conversation leaves it out.
    if (params.get('hidden')) messages.push({ role: 'user', parts: [{ system: '<foxwarm-system kind="session-settings-changed">\\nHIDDEN-ROW\\n</foxwarm-system>' }], __meta: { seq: 143, timestamp: 1765001550000 } })
    if (params.get('clean') && !params.get('until')) messages.pop()
    // The Conversation route sends display rows, not the raw history above. The block summary and
    // the settings-changed bookkeeping row have no display row; the tool call and its receipt
    // share one Activity.
    const rowsBySeq = new Map(messages.flatMap(message => message.__meta?.seq ? [[message.__meta.seq, message]] : []))
    const displayRows = [], displayDetails = {}
    for (const message of messages) {
      const seq = message.__meta?.seq
      if (!seq || message.parts?.[0]?.system?.includes('kind="session-settings-changed"')) continue
      if (seq === 138) {
        const lastSeq = rowsBySeq.has(140) ? 140 : rowsBySeq.has(139) ? 139 : 138
        const key = conversationKey(138, 0, 'activity')
        displayRows.push(activityRow({ seq: 138, lastSeq, timestamp: message.__meta.timestamp,
          activity: { called: 1, created: 0, sent: 0, received: 0, detailCount: [138, 139].filter(at => rowsBySeq.has(at)).length, pendingRequests: 0, missingRequests: 0, usage: null } }))
        displayDetails[key] = [138, 139].filter(at => rowsBySeq.has(at)).map(at => detailMessage(at, rowsBySeq.get(at).__meta.timestamp, rowsBySeq.get(at).role, rowsBySeq.get(at).parts))
        continue
      }
      if (seq === 139) continue
      if (message.role === 'user' && message.parts?.[0]?.text !== undefined) displayRows.push(userRow(seq, message.__meta.timestamp, message.parts[0].text))
      else if (message.role === 'model' && message.parts?.[0]?.text !== undefined) displayRows.push(textRow(seq, message.__meta.timestamp, 0, message.parts[0]))
    }
    const conversation = createConversationStore(displayRows, { details: displayDetails, version: 1,
      latestSeq: Math.max(0, ...messages.map(message => message.__meta?.seq ?? 0)) })
    const session = { id: 'fixture/quote', busy: false, runtimeState: { state: 'idle', busy: false, queueLength: queuedMessages.length }, queueLength: queuedMessages.length, messageCount: messages.length, historyVersion: 1 }
    window.__sent = []
    window.fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/message-scope')) return Response.json({ sendScope: session.id, serverTime: Date.now() })
      if (url.endsWith('/message')) {
        window.__sent.push(JSON.parse(init.body))
        return window.__fail ? new Response('{}', { status: 413 }) : Response.json({ accepted: true, sendScope: session.id })
      }
      if (init?.method === 'POST') return Response.json({ ok: true, success: true })
      if (url.includes('/history/conversation')) return conversationResponse(url, conversation, conversationTail(session, {}, { queuedMessages }))
      return Response.json(url.includes('/history') ? { session, messages, queuedMessages, queueLength: queuedMessages.length, historyVersion: 1 }
        : url.includes('/models') ? { models: [] }
        : url.includes('/asr/status') ? { configured: false, available: false } : {})
    }
    class Socket {
      static CLOSED = 3
      constructor() { this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/quote': 'fixture/quote' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    window.__history = []
    const Page = () => params.has('ime') ? <InlineComposerEditor
      ref={editor => window.editor = editor} draftId="ime" disabled={false} placeholder=""
      value={{ version: 1, segments: [{ type: 'text', text: 'prefix' }, { type: 'pasted-text', id: 'block', text: 'original' }] }}
      onChange={draft => window.draft = draft} onBlur={() => {}} onCommandKeyDown={() => false}
    /> : <div style={{ display: 'flex', height: '100%' }}>
      <div style={{ flex: 1, minWidth: 0, height: '100%' }}><Chat {...(params.has('historyMode') ? { historyMode: params.get('historyMode') } : {})} sessionId="fixture/quote" canonicalSessionId="fixture/quote" sessionDisplayName={zh ? '账单问题' : 'Invoice question'} timelineView={params.get('view') || 'detailed'} showUsageBadge={false}
        surface={params.get('surface') || 'workbench'} onOpenHistoryReference={params.get('history') ? (sessionId, reference) => window.__history.push(sessionId + ' ' + reference) : undefined} /></div>
      {!params.get('clean') && <p id="outside" style={{ width: 80 }}>Outside text</p>}
    </div>
    void setLocalePreference(zh ? 'zh-CN' : 'en').then(() => createRoot(document.getElementById('root')).render(<Page />))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'message-quote-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
  page.on('pageerror', error => console.error('pageerror', error.message))
  if (shots) await mkdir(shots, { recursive: true })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

async function mount(options = {}, viewport = DESKTOP) {
  await page.setViewport(viewport)
  await page.goto(`${fixtureUrl}/?${new URLSearchParams(options)}`, { waitUntil: 'load' })
  await page.evaluate(() => localStorage.clear())
  await page.goto(`${fixtureUrl}/?${new URLSearchParams(options)}`, { waitUntil: 'load' })
  await page.waitForSelector(`[data-quote-source="${options.until ? 137 : 142}"]`)
  await page.evaluate(() => document.fonts.ready)
  await wait(300)
}

test('IME replacing a pasted block followed by dictation restores the block on undo', async () => {
  await page.goto(`${fixtureUrl}/?ime`)
  await page.waitForSelector('[data-composer-pasted-text-id]')
  await page.focus(EDITOR)
  const chord = async key => {
    await page.keyboard.down('Control')
    await page.keyboard.press(key)
    await page.keyboard.up('Control')
  }
  await chord('a')
  const cdp = await page.createCDPSession()
  for (const text of ['n', 'ni', 'nih']) {
    await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
  }
  await cdp.send('Input.insertText', { text: '你好' })
  await cdp.detach()
  await page.waitForFunction(() => window.draft?.segments[0]?.text === '你好')
  await page.evaluate(() => {
    window.editor.beginTranscription()
    window.editor.updateTranscription('语音')
    window.editor.endTranscription(true)
  })
  const segments = () => page.evaluate(() => window.editor.flushForSubmit().segments)
  assert.deepEqual(await segments(), [{ type: 'text', text: '你好语音' }])
  await chord('z')
  await chord('z')
  assert.deepEqual(await segments(), [{ type: 'text', text: 'prefix' }, { type: 'pasted-text', id: 'block', text: 'original' }])
  await chord('y')
  await chord('y')
  assert.deepEqual(await segments(), [{ type: 'text', text: '你好语音' }])
})

/** The viewport box of one piece of rendered text, scrolled into the middle first. */
async function textBox(text, scroll = true) {
  const box = await page.evaluate((text, scroll) => {
    const walker = document.createTreeWalker(document.querySelector('.foxwarm-chat-root').parentElement.parentElement, NodeFilter.SHOW_TEXT)
    let found = null
    while (!found && walker.nextNode()) if (walker.currentNode.data.includes(text)) found = walker.currentNode
    if (!found) return null
    if (scroll) found.parentElement.scrollIntoView({ block: 'center', behavior: 'instant' })
    const range = document.createRange()
    const start = found.data.indexOf(text)
    range.setStart(found, start)
    range.setEnd(found, start + text.length)
    const rects = [...range.getClientRects()]
    const first = rects[0], last = rects.at(-1)
    return { left: first.left, top: first.top, height: first.height, right: last.right, bottom: last.bottom, lastTop: last.top }
  }, text, scroll)
  assert.ok(box, `rendered text: ${text}`)
  return box
}

/** Selects from the start of one text to the end of another with the mouse. */
async function drag(from, to = from) {
  // A press on text that is already selected would drag it instead.
  await page.evaluate(() => { if (document.querySelector('.foxwarm-chat-messages').contains(getSelection().anchorNode)) getSelection().removeAllRanges() })
  await textBox(from)
  await wait(80)
  const start = await textBox(from, false)
  const end = await textBox(to, false)
  await page.mouse.move(start.left + 1, start.top + start.height / 2)
  await page.mouse.down()
  await page.mouse.move(end.right - 1, (end.lastTop + end.bottom) / 2, { steps: 6 })
  assert.equal(await page.$(BAR), null, 'no bar while the pointer is down')
  await page.mouse.up()
}
const barShown = () => page.waitForFunction(selector => { const bar = document.querySelector(selector); return bar && bar.style.visibility === 'visible' }, { timeout: 3000 }, BAR)
const barGone = () => page.waitForFunction(selector => { const bar = document.querySelector(selector); return !bar || bar.style.visibility === 'hidden' }, { timeout: 3000 }, BAR)
const noBar = async () => { await wait(400); assert.equal(await page.$(BAR), null) }
const draft = () => page.evaluate(() => JSON.parse(localStorage.getItem('composer_draft_v1_fixture/quote') || '{"segments":[]}').segments.map(({ id, ...segment }) => segment))
const waitDraft = async predicate => { for (let i = 0; i < 40; i++) { if (predicate(await draft())) return; await wait(50) } assert.fail(JSON.stringify(await draft())) }
const clickQuote = async () => { await barShown(); await page.click(`${BAR} [data-selection-action="quote"]`); await page.waitForSelector(CHIP) }
const rowTop = source => page.$eval(`[data-quote-source="${source}"]`, element => Math.round(element.getBoundingClientRect().top - document.querySelector('.foxwarm-chat-messages').getBoundingClientRect().top))
/** Scrolls until `phrase` ends 15px above the composer, then selects it. */
const selectForLastLine = async phrase => {
  await textBox(phrase)
  await page.evaluate(phrase => {
    const composer = document.querySelector('.foxwarm-chat-composer')
    const top = composer.getBoundingClientRect().top + (parseFloat(getComputedStyle(composer).paddingTop) || 0)
    const walker = document.createTreeWalker(document.querySelector('[data-quote-source="142"]'), NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const start = walker.currentNode.data.indexOf(phrase)
      if (start < 0) continue
      const range = document.createRange()
      range.setStart(walker.currentNode, start)
      range.setEnd(walker.currentNode, start + phrase.length)
      document.querySelector('.foxwarm-chat-messages').scrollTop += range.getBoundingClientRect().bottom - (top - 15)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
      return
    }
  }, phrase)
}
const shot = async name => { if (shots) await page.screenshot({ path: join(shots, name), captureBeyondViewport: false }) }

test('selected text offers Quote past its end without disturbing the selection, and leaves with it', async () => {
  await mount()
  await drag('removing it today refunds')
  await barShown()
  const state = await page.evaluate(selector => ({ selection: String(getSelection()), bar: document.querySelector(selector).getBoundingClientRect().toJSON(), active: document.activeElement.tagName }), BAR)
  assert.equal(state.selection, 'removing it today refunds')
  const text = await textBox('removing it today refunds', false)
  assert.ok(state.bar.top >= text.bottom && state.bar.top < text.bottom + 12, JSON.stringify({ state, text }))

  // Pressing the bar keeps the selection; Escape takes only the bar away.
  await page.mouse.move(state.bar.x + 5, state.bar.y + 5)
  await page.mouse.down()
  assert.equal(await page.evaluate(() => String(getSelection())), 'removing it today refunds')
  await page.mouse.move(5, 5)
  await page.mouse.up()
  await page.keyboard.press('Escape')
  await barGone()
  assert.equal(await page.evaluate(() => String(getSelection())), 'removing it today refunds')

  // Scrolled out of view it hides; clearing the selection removes it.
  await drag('removing it today refunds')
  await barShown()
  await page.evaluate(() => { document.querySelector('.foxwarm-chat-messages').scrollTop -= 1500 })
  await barGone()
  await drag('removing it today refunds')
  await barShown()
  await page.evaluate(() => getSelection().removeAllRanges())
  await noBar()
})

test('only persisted rows of this timeline can be quoted', async () => {
  await mount()
  for (const text of ['UNSAVED-ROW', 'QUEUED-ROW', 'Outside text']) { await drag(text); await noBar() }
  await drag('needs nothing else', 'UNSAVED-ROW')
  await noBar()
  await page.click(EDITOR)
  await page.keyboard.type('composer words')
  await page.keyboard.down('Shift')
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowLeft')
  await page.keyboard.up('Shift')
  await noBar()
})

test('the bar is reachable with Tab and quotes from the keyboard', async () => {
  await mount()
  await drag('removing it today refunds')
  await barShown()
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement.dataset.selectionAction), 'quote')
  await page.keyboard.press('Enter')
  await page.waitForSelector(CHIP)
  assert.equal(await page.evaluate(() => document.activeElement.classList.contains('foxwarm-chat-composer-textarea')), true)
  await noBar()
})

test('assistant, tool, range and summary selections carry their own reference', async () => {
  await mount()
  const cases = [
    ['TOOL-OUTPUT prorated', undefined, '139', /^TOOL-OUTPUT prorated$/],
    ['proration rules', undefined, 'B#12', /^proration rules$/],
    ['go up by $12', 'the rest of the month', '137-140', /^go up by \$12\?\n[\s\S]*TOOL-OUTPUT[\s\S]*A seat was added on June 9, so the rest of the month$/],
    ['about $12.', 'refunds the full amount.', '140', /^about \$12\.\nFrom next month it is billed in full, by .*\$c = s \\cdot d\$\.\nIf the seat/],
  ]
  for (const [from, to, reference, text] of cases) {
    // The oldest rows mount only near the top.
    if (reference === 'B#12') { await page.click('[data-chat-scroll-button="top"]'); await page.waitForSelector('[data-quote-source^="B#12"]'); await wait(300) }
    await page.click(EDITOR)
    await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control')
    await page.keyboard.press('Backspace')
    if (reference === '137-140') { await page.click('[data-chat-scroll-button="bottom"]'); await wait(300) }
    await drag(from, to)
    await clickQuote()
    await waitDraft(segments => segments.length === 1 && segments[0].type === 'quote')
    const [segment] = await draft()
    assert.equal(segment.reference, reference)
    assert.match(segment.text, text)
  }
})

test('quotes mix with text as whole chips at the caret, and send in place', async () => {
  await mount()
  await page.click(EDITOR)
  await page.keyboard.type('one two')
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft')
  await drag('removing it today refunds')
  await clickQuote()
  await page.keyboard.type(' yes')
  await drag('Done, the seat is removed.')
  await clickQuote()
  const mixed = [
    { type: 'text', text: 'one' }, { type: 'quote', reference: '140', text: 'removing it today refunds' },
    { type: 'text', text: ' yes' }, { type: 'quote', reference: '142', text: 'Done, the seat is removed.' }, { type: 'text', text: ' two' },
  ]
  await waitDraft(segments => segments.length === 5)
  assert.deepEqual(await draft(), mixed)

  await page.keyboard.press('Backspace')
  await waitDraft(segments => segments.length === 3)
  await page.keyboard.down('Control'); await page.keyboard.press('z'); await page.keyboard.up('Control')
  await waitDraft(segments => segments.length === 5)
  assert.deepEqual(await draft(), mixed)

  // The draft survives a reload, as text and chips.
  await page.reload({ waitUntil: 'load' })
  await page.waitForFunction(selector => document.querySelectorAll(selector).length === 2, {}, CHIP)
  assert.deepEqual(await draft(), mixed)

  // A refusal keeps the structured draft in the pending list, separate from later typing.
  const wire = 'one<quote msg="140">removing it today refunds</quote> yes<quote msg="142">Done, the seat is removed.</quote> two'
  await page.evaluate(() => { window.__fail = true })
  await page.click('[data-composer-action="send"]')
  await page.waitForSelector('[data-pending-row="failed"]')
  assert.equal(await page.$(`form ${CHIP}`), null)
  await page.click(EDITOR)
  await page.keyboard.type('next draft')
  await page.click('[data-pending-menu]')
  await page.click('[data-context-menu-key="edit"]')
  await page.waitForSelector(`[data-pending-edit] ${CHIP}`)
  assert.deepEqual(await page.$$eval(`[data-pending-edit] ${CHIP}`, chips => chips.map(chip => chip.title)), [mixed[1].text, mixed[3].text])
  await page.click('[data-pending-edit] .cm-content')
  await page.keyboard.down('Control'); await page.keyboard.press('End'); await page.keyboard.up('Control')
  await page.keyboard.type('!')
  await page.evaluate(() => { window.__fail = false })
  await page.click('[data-pending-edit] .fw-button-primary')
  await page.waitForFunction(() => window.__sent.length === 2)
  const [first, edited] = await page.evaluate(() => window.__sent)
  assert.equal(first.parts[0].text, wire)
  assert.equal(edited.parts[0].text, wire + '!')
  assert.notEqual(first.clientMessageId, edited.clientMessageId)
  assert.equal(edited.attempt, 1)
  assert.deepEqual(await draft(), [{ type: 'text', text: 'next draft' }])
})

test('a quote never replaces text the draft still has selected', async () => {
  await mount()
  await page.click(EDITOR)
  await page.keyboard.type('retain all of this')
  await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control')
  await drag('removing it today refunds')
  await clickQuote()
  await waitDraft(segments => segments.some(segment => segment.type === 'quote'))
  assert.deepEqual(await draft(), [{ type: 'text', text: 'retain all of this' }, { type: 'quote', reference: '140', text: 'removing it today refunds' }])
})

test('a tool result that ends the history can be quoted and found again', async () => {
  // The coupled entries the app uses: Detailed reads active history, Conversation reads its
  // paged display rows. Other combinations are not product entry states.
  for (const [view, historyMode] of [['detailed', 'active'], ['conversation', 'continuous']]) {
    await mount({ until: '139', clean: '1', view })
    // In Conversation the result is inside the folded Activity.
    if (view === 'conversation') {
      await page.evaluate(() => localStorage.setItem('composer_draft_v1_fixture/quote', JSON.stringify({ version: 1, segments: [{ type: 'quote', id: 'q1', reference: '139', text: 'TOOL-OUTPUT' }] })))
      await page.reload({ waitUntil: 'load' })
      await page.waitForSelector('[data-quote-source="137"]')
    } else {
      await drag('TOOL-OUTPUT prorated')
      await clickQuote()
    }
    await page.waitForSelector(CHIP)
    await page.evaluate(() => { document.querySelector('.foxwarm-chat-messages').scrollTop = 0 })
    await wait(200)
    await page.click(`${CHIP} [data-composer-block-open]`)
    await page.waitForSelector('.fw-exec-link-flash', { timeout: 5000 })
    const flashed = await page.$eval('.fw-exec-link-flash', element => ({ key: element.dataset.chatMessageAnchorKey, top: element.getBoundingClientRect().top }))
    assert.match(flashed.key, /-138$/, `${view} ${historyMode}: the call's row shows its result`)
    assert.ok(flashed.top >= 0 && flashed.top < 820)
    assert.equal(await page.$('[data-quote-source-gone]'), null)
  }
})

test('a loaded source that the view leaves out is reported at once', async () => {
  await mount({ view: 'conversation', hidden: '1' })
  await page.evaluate(() => localStorage.setItem('composer_draft_v1_fixture/quote', JSON.stringify({ version: 1, segments: [{ type: 'quote', id: 'q1', reference: '143', text: 'HIDDEN-ROW' }] })))
  await page.reload({ waitUntil: 'load' })
  await page.waitForSelector(CHIP)
  await wait(300)
  assert.equal(await page.$('[data-quote-source="143"]'), null)
  await page.click(`${CHIP} [data-composer-block-open]`)
  await page.waitForSelector('[data-quote-source-gone]', { timeout: 3000 })
  assert.equal(await page.$('.fw-exec-link-flash'), null)
})

test('a chip can be removed, and opens its source with a highlight', async () => {
  await mount()
  await drag('removing it today refunds')
  await clickQuote()
  await page.evaluate(() => { document.querySelector('.foxwarm-chat-messages').scrollTop = 0 })
  await wait(200)
  await page.click(`${CHIP} [data-composer-block-open]`)
  await page.waitForSelector('[data-quote-source="140"].fw-exec-link-flash')
  // The last rows can't reach the top of the timeline; the row is on screen either way.
  assert.ok(await rowTop('140') >= 0 && await rowTop('140') < 500)
  await page.click(`${CHIP} [data-composer-block-remove]`)
  await page.waitForFunction(selector => !document.querySelector(selector), {}, CHIP)
  assert.deepEqual(await draft(), [])
})

test('the whole-message action quotes the beginning of a message', async () => {
  for (const view of ['detailed', 'conversation']) {
    await mount({ view })
    for (const [source, text] of [['140', /^A seat was added on June 9[\s\S]{150,190}…$/], ['137', /^Why did this month's invoice go up by \$12\?$/], ['141', /^It was a mistake, please remove it\.\s+Does this still need anything\?\s+<quote msg="x">LOOKALIKE<\/quote>$/]]) {
      const row = await page.$(`[data-quote-source="${source}"]`)
      await row.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
      await row.hover()
      const action = await row.$('[data-message-reference-copy] + [data-message-quote]')
      assert.ok(action, `${view} ${source}: Quote message follows the reference action`)
      await action.click()
      await page.waitForSelector(CHIP)
      await waitDraft(segments => segments.length === 1)
      const [segment] = await draft()
      assert.equal(segment.reference, source)
      assert.match(segment.text, text)
      await page.click(`${CHIP} [data-composer-block-remove]`)
      await waitDraft(segments => segments.length === 0)
    }
  }
})

test('a sent quote is a block in its place that leads to its source or says it is gone', async () => {
  await mount()
  const sent = '[data-quote-source="141"]'
  const parts = await page.$eval(`${sent} pre`, element => [...element.children].map(child => child.dataset.messageQuoteBlock ?? child.textContent))
  assert.deepEqual(parts, ['140', 'It was a mistake, please remove it.', 'B#12', 'Does this still need anything?', '7', '<quote msg="x">LOOKALIKE</quote>'])
  // Each quote sits closer to the reply under it than to the reply above it.
  const gaps = await page.$eval(`${sent} pre`, element => {
    const [, reply, quote, next] = [...element.children].map(child => child.getBoundingClientRect())
    return { above: quote.top - reply.bottom, below: next.top - quote.bottom }
  })
  assert.ok(gaps.above >= gaps.below + 8, JSON.stringify(gaps))
  // A long excerpt is clipped and opens in place.
  const expand = await page.$$(`${sent} [data-message-quote-expand]`)
  assert.equal(expand.length, 1)
  const height = () => page.$eval(`${sent} [data-message-quote-block="7"]`, element => element.offsetHeight)
  const before = await height()
  await expand[0].click()
  assert.ok(await height() > before)

  // Collapsed again, the first quote is clear of the floating scroll button.
  await page.click(`${sent} [data-message-quote-expand]`)
  await wait(100)
  await page.click(`${sent} [data-message-quote-block="140"] [data-message-quote-open]`)
  await page.waitForSelector('[data-quote-source="140"].fw-exec-link-flash')
  await page.click(`${sent} [data-message-quote-block="B#12"] [data-message-quote-open]`)
  await page.waitForSelector('[data-quote-source^="B#12"].fw-exec-link-flash')
  assert.ok(Math.abs(await rowTop('B#12:1-100')) < 100)

  await page.click('[data-chat-scroll-button="bottom"]')
  await page.waitForSelector(`${sent} [data-message-quote-block="7"]`)
  await wait(300)
  await page.click(`${sent} [data-message-quote-block="7"] [data-message-quote-open]`)
  await page.waitForSelector('[data-quote-source-gone]')
  await mount({ history: '1' })
  await page.click(`${sent} [data-message-quote-block="7"] [data-message-quote-open]`)
  await page.waitForFunction(() => window.__history.length === 1)
  assert.deepEqual(await page.evaluate(() => window.__history), ['fixture/quote msg#7'])
})

test('Find in chat finds and highlights a quote inside a message', async () => {
  await mount()
  await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control')
  await page.waitForSelector('[data-chat-search] input')
  await page.type('[data-chat-search] input', 'the old job was removed')
  await wait(500)
  const found = await page.evaluate(() => [...CSS.highlights.values()].flatMap(highlight => [...highlight]).map(range => ({ text: range.toString(), quote: range.startContainer.parentElement.closest('[data-message-quote-block]')?.dataset.messageQuoteBlock ?? null })))
  assert.equal(found.length, 1)
  assert.equal(found[0].text, 'the old job was removed')
  // Both the summary and its quote match.
  assert.match(await page.$eval('[data-chat-search]', element => element.textContent), /\/\s*2/)
})

test('a read-only view offers no quoting but still opens quotes', async () => {
  await mount({ surface: 'readonly' })
  await drag('removing it today refunds')
  await noBar()
  assert.equal(await page.$('[data-message-quote]'), null)
  assert.ok(await page.$('[data-message-quote-open]'))
})

test('on touch the bar sits below the selection, clear of its handles, with a touch-sized action', async () => {
  await mount({}, PHONE)
  await textBox('removing it today refunds')
  await wait(200)
  const select = () => page.evaluate(() => {
    const walker = document.createTreeWalker(document.querySelector('[data-quote-source="140"]'), NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const start = walker.currentNode.data.indexOf('removing it today refunds')
      if (start < 0) continue
      getSelection().setBaseAndExtent(walker.currentNode, start, walker.currentNode, start + 25)
      return
    }
  })
  await select()
  await barShown()
  const text = await textBox('removing it today refunds', false)
  const bar = await page.$eval(BAR, element => element.getBoundingClientRect().toJSON())
  assert.ok(bar.top >= text.bottom + 24, JSON.stringify({ bar, text }))
  assert.ok(bar.height >= 44 && bar.left >= 0 && bar.right <= 390)
  await page.tap(`${BAR} [data-selection-action="quote"]`)
  await page.waitForSelector(CHIP)
  const [segment] = await draft()
  assert.deepEqual(segment, { type: 'quote', reference: '140', text: 'removing it today refunds' })
  assert.equal(await page.evaluate(() => document.activeElement.classList.contains('foxwarm-chat-composer-textarea')), true)

  // The phone header overlays the timeline; the source lands below it.
  await page.evaluate(() => { document.querySelector('.foxwarm-chat-messages').scrollTop = 0 })
  await wait(200)
  await page.tap(`${CHIP} [data-composer-block-open]`)
  await page.waitForSelector('[data-quote-source="140"].fw-exec-link-flash')
  assert.ok(await rowTop('140') >= 60)
})

test('on touch, a selection just above the composer has the bar above it, off its text and handles', async () => {
  await mount({ clean: '1' }, PHONE)
  const phrase = 'Done, the seat is removed.'
  await selectForLastLine(phrase)
  await barShown()
  const text = await textBox(phrase, false)
  const bar = await page.$eval(BAR, element => element.getBoundingClientRect().toJSON())
  assert.ok(bar.bottom <= text.top - 56, JSON.stringify({ bar, text }))
  assert.ok(bar.top >= 60)
  await shot('1-bar-phone-last-line.png')
})

test('screenshots', { skip: !shots }, async () => {
  for (const [device, viewport] of [['desktop', { ...DESKTOP, width: 1440, height: 900 }], ['phone', PHONE]]) for (const theme of ['light', 'dark']) for (const locale of ['en', 'zh-CN']) {
    const name = `${device}-${theme}-${locale}`
    await mount({ clean: '1', theme, locale, view: 'conversation' }, viewport)
    const phrase = locale === 'en' ? 'removing it today refunds the full amount' : '今天移除可以全额退回'
    await textBox(phrase)
    await wait(200)
    await page.evaluate(phrase => {
      const walker = document.createTreeWalker(document.querySelector('[data-quote-source="140"]'), NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        const start = walker.currentNode.data.indexOf(phrase)
        if (start >= 0) { getSelection().setBaseAndExtent(walker.currentNode, start, walker.currentNode, start + phrase.length); return }
      }
    }, phrase)
    await barShown()
    await shot(`1-bar-${name}.png`)
    await page.click(`${BAR} button`)
    await page.waitForSelector(CHIP)
    await page.keyboard.type(locale === 'en' ? ' Please remove it. ' : ' 请移除。')
    await wait(200)
    await shot(`2-chip-${name}.png`)
    await page.evaluate(() => { const element = document.querySelector('.foxwarm-chat-messages'); element.scrollTop = element.scrollHeight })
    await wait(300)
    await shot(`3-sent-${name}.png`)
  }
})
