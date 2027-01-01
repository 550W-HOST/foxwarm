// An open question or approval stays usable however much the message box holds: a long draft,
// attachments, comments or messages that were not sent, above a phone's keyboard and in stacked
// split panes, against a real Main. FOXWARM_WEBKIT names a module exporting Playwright's `webkit`
// and `devices`; with it the same steps also run in WebKit. All data is fictional.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const host = await createHostFixture('request-room')
const shots = process.env.FOXWARM_SCREENSHOT_DIR
if (shots) await mkdir(shots, { recursive: true })
const STATE_KEY = 'foxwarm_workbench_state_v4'
const picture = join(host.root, 'receipt.png')
const LONG = Array.from({ length: 9 }, (_, index) => `Line ${index + 1} of a draft that is not finished yet.`).join('\n')
const errors = []
let chromium

const options = Array.from({ length: 6 }, (_, index) => ({ label: `Plan ${index + 1}`, description: 'What this plan costs, how long it takes and what it leaves for later.' }))
const CALLS = {
  questions: ['ask_user', { questions: [{ question: 'Which plan suits the trip?', options }, { question: 'And which one if it rains?', options }] }],
  approvals: ['exec', { summary: 'Remove the old bookings', command: Array.from({ length: 30 }, (_, index) => `echo booking ${index + 1}`).join('\n') }],
}
const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  const call = JSON.parse(raw).input.at(-1)?.type !== 'function_call_output' && CALLS[/ROOM:(\w+)/.exec(raw)?.[1]]
  const output = call ? { type: 'function_call', call_id: 'room', name: call[0], arguments: JSON.stringify(call[1]) } : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Noted.' }] }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [output], usage: { input_tokens: 4, output_tokens: 2 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')

before(async () => {
  await writeFile(picture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
  await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
  await writeFile(join(host.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-exec\n    action: ask\n    op: env.exec\n')
  await host.start()
  chromium = await host.openApp()
})
after(async () => { model.close(); await host.cleanup(); assert.deepEqual(errors, []) })

let count = 0
/** A new Session that asks two questions, or waits for an approval. */
async function requestSession(kind) {
  const id = `${kind}-${++count}`
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: id })).status, 200)
  assert.equal((await host.api('POST', `/api/sessions/${id}/message`, { text: 'ROOM:' + kind })).status, 202)
  await until(async () => (await host.api('GET', `/api/sessions/${id}/questions`)).body[kind]?.some(item => ['open', 'pending'].includes(item.status)), `the request of ${id}`)
  return id
}

const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
async function inChromium(view, run) {
  const page = await chromium.browser().newPage()
  try {
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewport(view)
    await run(page, { attach: async selector => (await page.$(selector)).uploadFile(picture) })
  } finally { await page.close() }
}
async function inWebKit({ width, height, isMobile }, run) {
  const { webkit, devices } = await import(process.env.FOXWARM_WEBKIT)
  const browser = await webkit.launch()
  try {
    const page = await (await browser.newContext(isMobile ? { ...devices['iPhone 15'], viewport: { width, height } } : { viewport: { width, height } })).newPage()
    // WebKit also reports the requests that a navigation ends.
    page.on('pageerror', error => { if (!error.message.endsWith('due to access control checks.')) errors.push(error.message) })
    const waitForSelector = page.waitForSelector.bind(page)
    page.waitForSelector = (selector, { hidden } = {}) => waitForSelector(selector, { state: hidden ? 'hidden' : 'attached' })
    await page.goto(host.origin)
    await page.fill('input[type="password"]', host.token); await page.click('button[type="submit"]')
    await waitForWebUiReady(page)
    await run(page, { attach: selector => page.setInputFiles(selector, picture) })
  } finally { await browser.close() }
}

/** What main.tsx publishes for an on-screen keyboard, kept over a headless WebKit's late first `resize`. */
const raiseKeyboard = (page, height, offset) => page.evaluate(([height, offset]) => {
  const root = document.documentElement
  document.head.appendChild(document.createElement('style')).textContent = `:root { --foxwarm-app-height: ${height}px !important; --foxwarm-app-top-offset: ${offset}px !important }`
  root.setAttribute('data-foxwarm-viewport-pinned', '')
  root.toggleAttribute = () => true
  // WebKit applies the sheet with its next frame.
  return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done))))
}, [height, offset])

async function openPhone(page, mode, id) {
  assert.equal((await host.api('POST', '/api/webui/settings', { mode })).status, 200)
  await page.goto(host.origin); await waitForWebUiReady(page)
  if (mode === 'full') await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  if (mode === 'full') await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  else { await page.tap('[data-simple-drawer-open]'); await page.waitForSelector(`[data-simple-topic="${id}"]`); await page.tap(`[data-simple-topic="${id}"]`) }
  return '.foxwarm-chat-root'
}
/** Two Chats one above the other; the request is in the upper one. */
async function openSplit(page, id, other) {
  assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
  // From a document that isn't the app, which would save its own layout as it leaves.
  await page.goto(`${host.origin}/api/webui/settings`)
  const pane = (name, session) => ({ id: name, kind: 'pane', tabIds: [`chat:${session}`], activeTabId: `chat:${session}`, collapsed: false })
  await page.evaluate(([key, state]) => localStorage.setItem(key, JSON.stringify({ state, version: 1 })), [STATE_KEY, {
    version: 4, tabsById: Object.fromEntries([id, other].map(session => [`chat:${session}`, { id: `chat:${session}`, type: 'chat', sessionId: session, title: session }])), focusedPaneId: 'upper', recentPaneIds: ['upper'],
    root: { id: 'root', kind: 'split', direction: 'column', sizes: [50, 50], children: [pane('upper', id), pane('lower', other)] },
  }])
  await page.goto(`${host.origin}/#tab/${encodeURIComponent(`chat:${id}`)}`); await waitForWebUiReady(page)
  return `[data-workbench-content-tab="chat:${id}"]`
}

/** Types through the clipboard's path, so nine lines are one step. */
const paste = (page, editor, text) => page.evaluate(([editor, text]) => {
  const element = document.querySelector(editor); element.focus()
  const data = new DataTransfer(); data.setData('text/plain', text)
  element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
}, [editor, text])
const settle = page => page.evaluate(() => new Promise(done => setTimeout(done, 400)))
/** Puppeteer passes a page function's argument after its options, Playwright before them. */
const args = (engine, run, argument) => engine === 'WebKit' ? [run, argument] : [run, {}, argument]

/** What of the Chat can be seen and pressed right now, and what can't. */
const usable = (page, root) => page.evaluate(root => {
  const chat = document.querySelector(root), wrong = []
  const seen = selector => [...chat.querySelectorAll(selector)].find(element => element.getClientRects().length)
  const box = element => element.getBoundingClientRect()
  const region = box(seen('.foxwarm-chat-message-region')), header = seen('[data-mobile-chat-header]')
  const top = header ? box(header).bottom : region.top
  const body = seen('[data-question-dock-body]'), actions = seen('[data-dock-actions]')
  // Whole inside `within`, and what a press on its middle or near its corners reaches.
  const reachable = (element, name, within) => {
    const { left, right, top, bottom } = box(element)
    if (top < within.top - 0.5 || bottom > within.bottom + 0.5) wrong.push(`${name} is cut: ${Math.round(top)}–${Math.round(bottom)} in ${Math.round(within.top)}–${Math.round(within.bottom)}`)
    for (const [x, y] of [[(left + right) / 2, (top + bottom) / 2], [left + 8, top + 6], [right - 8, bottom - 6]]) if (!element.contains(document.elementFromPoint(x, y))) { wrong.push(`${name} is covered`); break }
  }
  if (box(seen('[data-question-dock]')).top < top - 0.5) wrong.push('the request goes under the header')
  if (box(seen('.foxwarm-chat-composer-form')).bottom > region.bottom) wrong.push('the message box leaves the Chat')
  const buttons = () => [...actions.querySelectorAll('button')].forEach(button => reachable(button, button.textContent, box(body)))
  body.scrollTop = 0; buttons()
  if (box(actions).top - box(body).top < 44) wrong.push('nothing of the request shows above its buttons')
  const field = seen('[data-question-dock-body] textarea')
  field.scrollIntoView({ block: 'nearest' }); buttons()
  reachable(field, 'the field', { top: box(body).top, bottom: box(actions).top })
  reachable(seen('.foxwarm-composer-send-button'), 'Send', region)
  const editor = seen('.foxwarm-chat-composer-form .cm-scroller')
  if (box(editor).height < 34 || box(editor).top < box(seen('.foxwarm-chat-composer-form')).top) wrong.push('the draft has no line left')
  return { wrong, editor: Math.round(box(editor).height), line: !!chat.querySelector('[data-composer-line]') }
}, root)
const press = async (page, selector, name) => {
  const { x, y } = await page.evaluate(([selector, name]) => {
    const { left, top, width, height } = [...document.querySelectorAll(selector)].find(element => element.getClientRects().length && (!name || element.textContent === name)).getBoundingClientRect()
    return { x: left + width / 2, y: top + height / 2 }
  }, [selector, name])
  await page.mouse.click(x, y)
}

// iOS Safari leaves 395 px above its keyboard; 332 is a home-screen app with two notices.
const [KEYBOARD, NOTICES] = [395, 332]
// Where the approval's buttons take two rows, and where they are shorter.
const NARROW = { ...PHONE, width: 320 }
const DESKTOP = { width: 1280, height: 800 }, LOW = { width: 1280, height: 720 }
const CASES = [
  ['a long draft over a phone\'s keyboard', PHONE, 'full', 'approvals', ['draft'], KEYBOARD],
  ['a long draft over a phone\'s keyboard, in simple mode', PHONE, 'simple', 'approvals', ['draft'], KEYBOARD],
  ['a picture over a phone\'s keyboard', PHONE, 'full', 'questions', ['picture'], KEYBOARD],
  ['a picture and a long draft over a phone\'s keyboard', PHONE, 'full', 'questions', ['picture', 'draft'], KEYBOARD],
  ['a message not sent, comments and a long draft over a phone\'s keyboard', PHONE, 'full', 'questions', ['unsent', 'comments', 'draft'], KEYBOARD],
  ['a long draft over a phone\'s keyboard under two notices', PHONE, 'full', 'approvals', ['draft'], NOTICES],
  ['a long draft over a narrow phone\'s keyboard', NARROW, 'full', 'approvals', ['draft'], KEYBOARD],
  ['a long draft over a narrow phone\'s keyboard under two notices', NARROW, 'full', 'approvals', ['draft'], NOTICES],
  ['a long draft over a phone\'s keyboard, in Chinese', PHONE, 'full', 'approvals', ['draft'], KEYBOARD, 'zh-CN'],
  ['a long draft over a narrow phone\'s keyboard, in Chinese', NARROW, 'full', 'approvals', ['draft'], KEYBOARD, 'zh-CN'],
  ['a long draft in stacked panes', DESKTOP, 'split', 'questions', ['draft']],
  ['a long draft in stacked panes', DESKTOP, 'split', 'approvals', ['draft']],
  ['a message not sent and a long draft in stacked panes', DESKTOP, 'split', 'questions', ['unsent', 'draft']],
  ['a long draft in low stacked panes', LOW, 'split', 'questions', ['draft']],
  ['comments in low stacked panes', LOW, 'split', 'questions', ['comments']],
  ['everything in low stacked panes', LOW, 'split', 'questions', ['unsent', 'comments', 'picture', 'draft']],
]
for (const [engine, open, skip] of [['Chromium', inChromium, false], ['WebKit', inWebKit, !process.env.FOXWARM_WEBKIT && 'FOXWARM_WEBKIT is not set']]) {
  for (const [name, view, mode, kind, holds, keyboard, locale = 'en'] of CASES) test(`${engine}: ${kind} beside ${name}`, { skip }, () => open(view, async (page, { attach }) => {
    const id = await requestSession(kind)
    // From a document that isn't the app; Chromium's cases share one storage.
    await page.goto(`${host.origin}/api/webui/settings`)
    await page.evaluate(locale => localStorage.setItem('foxwarm_locale_v1', locale), locale)
    const root = mode === 'split' ? await openSplit(page, id, await requestSession('approvals')) : await openPhone(page, mode, id)
    const at = selector => `${root} ${selector}`, editor = at('.foxwarm-chat-composer-form .cm-content'), send = at('.foxwarm-composer-send-button')
    await page.waitForSelector(at('[data-question-dock-body] textarea')); await page.waitForSelector(editor)
    // One row only where nothing else fits.
    const line = mode === 'split' || keyboard === NOTICES
    /** A headless WebKit may take several frames for a new layout. */
    const fits = async what => {
      let state
      await until(async () => {
        state = await usable(page, root)
        if (state.line !== line) state.wrong.push(line ? 'the message box is not one row' : 'the message box is one row')
        return !state.wrong.length
      }, what, 8000).catch(error => { throw new Error(`${error.message}: ${state?.wrong.join('; ')}`) })
      return state
    }
    if (holds.includes('unsent')) {
      await page.evaluate(() => { const request = window.fetch; window.fetch = (url, init) => String(url).endsWith('/message') ? Promise.resolve(new Response(JSON.stringify({ error: 'Too large.' }), { status: 413, headers: { 'content-type': 'application/json' } })) : request(url, init) })
      await paste(page, editor, 'An earlier message')
      await page.waitForSelector(`${send}:not(:disabled)`); await page.click(send)
      await page.waitForSelector(at('[data-pending-row="failed"]'))
    }
    if (holds.includes('comments')) {
      await page.evaluate(id => {
        const key = `foxwarm_doc_notes_v1:/api:instance:${id}`
        localStorage.setItem(key, JSON.stringify([1, 2].map(day => ({ id: 'day-' + day, file: '/plans/trip.md', quote: 'Day ' + day, comment: 'Leave earlier.' }))))
        window.dispatchEvent(new StorageEvent('storage', { key }))
      }, id)
      await page.waitForSelector(at('[data-composer-notes]'))
    }
    if (holds.includes('picture')) { await attach(at('[data-composer-file-input]')); await page.waitForSelector(at('.composer-attachment-tile')) }
    if (holds.includes('draft')) await paste(page, editor, LONG)
    if (keyboard) await raiseKeyboard(page, keyboard, 268)
    await fits('the request beside it')
    await settle(page)
    if (shots) await page.screenshot({ path: join(shots, `${engine}-${kind}-${name.replaceAll(/\W+/g, '-')}.png`) })
    const crowded = await fits('the request beside it')
    if (holds.includes('draft')) await until(() => page.evaluate(root => {
      const box = document.querySelector(root + ' .foxwarm-chat-composer-form .cm-scroller').getBoundingClientRect(), range = document.createRange()
      range.selectNodeContents([...document.querySelectorAll(root + ' .foxwarm-chat-composer-form .cm-line')].at(-1))
      const end = [...range.getClientRects()].at(-1)
      return end.top >= box.top - 1 && end.bottom <= box.bottom + 1
    }, root), 'the end of the draft, where typing goes on, to show')

    if (kind === 'questions') {
      await press(page, at('[data-dock-actions] button'), 'Next')
      await page.waitForFunction(...args(engine, root => document.querySelector(root + ' [data-question-dock-body] legend').textContent === 'And which one if it rains?', root))
      await fits('the next question')
      await press(page, at('[data-question-dock] > button'))
    } else {
      await press(page, at('[data-approval-decision="approve"]'))
      await until(async () => (await host.api('GET', `/api/sessions/${id}/questions`)).body.approvals.some(item => item.status === 'approved'), 'the approval')
    }
    // The message box takes its usual size again, with all it held.
    await page.waitForFunction(...args(engine, root => !document.querySelector(root + ' [data-question-dock-body]'), root))
    // On a phone it is one row after another button was pressed, until it is written in again.
    if (view.isMobile) { await page.waitForSelector(at('[data-composer-summary="draft"]')); await settle(page); await page.tap(at('[data-composer-summary]')) }
    await settle(page)
    const after = await page.evaluate(root => {
      const chat = document.querySelector(root), height = selector => Math.round(chat.querySelector(selector)?.getBoundingClientRect().height ?? 0)
      return { text: [...chat.querySelectorAll('.foxwarm-chat-composer-form .cm-line')].map(line => line.textContent).join('\n'), editor: height('.foxwarm-chat-composer-form .cm-scroller'), tile: height('.composer-attachment-tile'), notes: height('[data-composer-notes]'), unsent: height('[data-pending-messages]') }
    }, root)
    if (holds.includes('draft')) { assert(after.text.includes(LONG), after.text); assert(after.editor >= Math.min(crowded.editor, 35), `${after.editor}`) }
    if (holds.join() === 'draft' && keyboard === KEYBOARD) assert.equal(after.editor, 136)
    if (holds.includes('picture')) assert.equal(after.tile, 96)
    if (holds.includes('comments')) assert(after.notes > 30)
    if (holds.includes('unsent')) assert(after.unsent >= 32)
  }))
}
