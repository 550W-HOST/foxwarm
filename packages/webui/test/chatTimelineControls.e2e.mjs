import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import { screenshotDir } from './screenshots.mjs'

// Real Chat over a scripted history: Conversation reasoning badges follow their Activity's
// disclosure, the message hover actions copy a message reference, usage triggers and panels
// use coherent cursors, and usage panels open over the timeline without moving it.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
let browser, page, server, fixtureUrl
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the timeline controls browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    const params = new URLSearchParams(location.search)
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: params.get('theme') || 'light' })
    let seq = 0
    const at = () => 1765000000000 + seq * 7000
    const row = (role, parts, meta = {}) => { seq++; return { role, parts, __meta: { seq, timestamp: at(), ...meta } } }
    const usage = (cachedTokens, inputTokens, outputTokens, reasoningTokens) => ({ usage: { cachedTokens, inputTokens, outputTokens, reasoningTokens, cost: 0.0123 }, modelId: 'local/wire', effort: 'high', requestTiming: { startedAt: at() - 4000, endedAt: at(), durationMs: 4000 } })
    const turn = (label, id) => [
      row('user', [{ text: 'Please check ' + label + '.' }]),
      row('model', [{ functionCall: { id, name: 'exec', args: { command: 'npm test -- ' + label, summary: 'Run ' + label } } }], usage(800000, 1200, 40)),
      row('tool', [{ functionResponse: { tool_use_id: id, name: 'exec', response: { output: label + ' passed' } } }]),
      row('model', [{ thinking: '', providerMeta: { encryptedThinking: 'opaque-' + id } }, { text: label.toUpperCase() + '-REPLY: everything passed.\\n\\n' + 'The suite finished without failures. '.repeat(6) }], usage(801000, 300, 90, 321)),
    ]
    const filler = Array.from({ length: 10 }, (_, index) => row(index % 2 ? 'model' : 'user', [{ text: 'Filler ' + index + '\\n\\n' + 'Readable paragraph. '.repeat(30) }]))
    const messages = [...filler, ...turn('alpha', 'call-a'), ...turn('beta', 'call-b'),
      // An unsaved local row has no sequence and therefore no reference.
      { role: 'user', parts: [{ text: 'UNSAVED-ROW' }], __meta: { timestamp: at() + 1000, temporary: true } }]
    const queuedMessages = [{ role: 'user', parts: [{ text: 'QUEUED-ROW' }], __meta: { queuedPreview: true, queueType: 'user', clientMessageId: 'queued-1', timestamp: at() + 2000 } }]
    // Static prepared Conversation rows. Activity usage and attribution are declared explicitly.
    const conversationRows = [
      ...messages.slice(0, 10).map(message => message.role === 'user'
        ? { key: message.__meta.seq + ':0:user:0', kind: 'user', seq: message.__meta.seq, lastSeq: message.__meta.seq, literalUserText: true, message }
        : { key: message.__meta.seq + ':0:text:0', kind: 'text', seq: message.__meta.seq, lastSeq: message.__meta.seq, partIndex: 0, message }),
      { key: '11:0:user:0', kind: 'user', seq: 11, lastSeq: 11, literalUserText: true, message: messages[10] },
      { key: '12:0:activity:0', kind: 'activity', seq: 12, lastSeq: 14, partIndex: 0, role: 'model', timestamp: messages[11].__meta.timestamp,
        activity: { detailCount: 3, called: 1, created: 0, sent: 0, received: 0, requestFailed: false, pendingRequests: 0, missingRequests: 0,
          usage: { usage: { cachedTokens: 1601000, inputTokens: 1500, outputTokens: 130, cost: 0.0246 }, callCount: 2,
            attribution: { models: ['local/wire (high)', 'local/wire (high)'], timestamps: [messages[11].__meta.timestamp, messages[13].__meta.timestamp],
              apiDurationsMs: [null, null], messageSeqs: [12, 14], textRedaction: [null, null] } } } },
      { key: '14:1:text:0', kind: 'text', seq: 14, lastSeq: 14, partIndex: 1,
        message: { role: 'model', __meta: { seq: 14, timestamp: messages[13].__meta.timestamp, modelId: 'local/wire', effort: 'high' },
          parts: [{ text: messages[13].parts[1].text }] }, reasoningBadges: [{ reasoningTokens: 321 }] },
      { key: '15:0:user:0', kind: 'user', seq: 15, lastSeq: 15, literalUserText: true, message: messages[14] },
      { key: '16:0:activity:0', kind: 'activity', seq: 16, lastSeq: 18, partIndex: 0, role: 'model', timestamp: messages[15].__meta.timestamp,
        activity: { detailCount: 3, called: 1, created: 0, sent: 0, received: 0, requestFailed: false, pendingRequests: 0, missingRequests: 0,
          usage: { usage: { cachedTokens: 1601000, inputTokens: 1500, outputTokens: 130, cost: 0.0246 }, callCount: 2,
            attribution: { models: ['local/wire (high)', 'local/wire (high)'], timestamps: [messages[15].__meta.timestamp, messages[17].__meta.timestamp],
              apiDurationsMs: [null, null], messageSeqs: [16, 18], textRedaction: [null, null] } } } },
      { key: '18:1:text:0', kind: 'text', seq: 18, lastSeq: 18, partIndex: 1,
        message: { role: 'model', __meta: { seq: 18, timestamp: messages[17].__meta.timestamp, modelId: 'local/wire', effort: 'high' },
          parts: [{ text: messages[17].parts[1].text }] }, reasoningBadges: [{ reasoningTokens: 321 }] },
      // The unsaved local row has no message sequence and therefore no reference.
      { key: '0:0:user:0', kind: 'user', seq: 0, lastSeq: 0, literalUserText: true,
        message: { role: 'user', parts: [{ text: 'UNSAVED-ROW' }], __meta: { timestamp: messages.at(-1).__meta.timestamp } } },
    ]
    const conversationDetails = {
      '12:0:activity:0': { historyVersion: 1, latestSeq: 18, row: '12:0:activity:0', throughSeq: 14, hasEarlier: false, hasLater: false,
        messages: [messages[11], messages[12], { ...messages[13], parts: [messages[13].parts[0]] }] },
      '16:0:activity:0': { historyVersion: 1, latestSeq: 18, row: '16:0:activity:0', throughSeq: 18, hasEarlier: false, hasLater: false,
        messages: [messages[15], messages[16], { ...messages[17], parts: [messages[17].parts[0]] }] },
    }
    const session = { id: 'fixture/timeline', busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 1 }, queueLength: 1, messageCount: messages.length, historyVersion: 1 }
    const conversationTail = { session, queueLength: 1, queuedMessages,
      controls: { isEmpty: false, turnIncomplete: false, latestUserInputAt: [...messages].reverse().find(message => message.role === 'user' && message.__meta?.seq)?.__meta?.timestamp ?? null },
      confirmedIds: [] }
    const conversationResponse = (url, page) => Response.json(new URL(url, location.href).searchParams.get('tail') === '1' ? { ...page, tail: conversationTail } : page)
    window.fetch = async input => {
      const url = String(input)
      if (url.includes('/history/conversation/details')) {
        const row = new URL(url, location.href).searchParams.get('row')
        return conversationDetails[row] ? Response.json(conversationDetails[row]) : Response.json({ error: 'Missing activity' }, { status: 404 })
      }
      if (url.includes('/history/conversation')) return conversationResponse(url, { historyVersion: 1, latestSeq: 18, hasEarlier: false, hasLater: false, rows: conversationRows })
      return Response.json(url.includes('/history') ? { session, messages, queuedMessages, queueLength: 1, historyVersion: 1 }
        : url.includes('/models') ? { models: [] }
        : url.includes('/asr/status') ? { configured: false, available: false } : {})
    }
    class Socket {
      static CLOSED = 3
      constructor() { this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/timeline': 'fixture/timeline' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    window.__copied = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__copied.push(text) } } })
    createRoot(document.getElementById('root')).render(<Chat sessionId="fixture/timeline" canonicalSessionId="fixture/timeline" sessionDisplayName="Timeline controls" timelineView={params.get('view') || 'conversation'} />)
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-timeline-controls-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
  if (shots) await mkdir(shots, { recursive: true })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

async function mount(view, theme = 'light') {
  await page.setViewport({ width: 1200, height: 820 })
  await page.goto(`${fixtureUrl}/?view=${view}&theme=${theme}`, { waitUntil: 'load' })
  await page.waitForFunction(() => {
    const text = document.querySelector('[data-chat-timeline="committed"]')?.textContent || ''
    return text.includes('UNSAVED-ROW') && text.includes('ALPHA-REPLY') && text.includes('BETA-REPLY')
  })
  await wait(200)
}
const shot = async (name, element, margin = 24) => {
  if (!shots) return
  const box = await element.boundingBox()
  // Without captureBeyondViewport: resizing the viewport for a capture would close open panels.
  await page.screenshot({ path: join(shots, name), captureBeyondViewport: false, clip: { x: Math.max(0, box.x - margin), y: Math.max(0, box.y - margin), width: box.width + margin * 2, height: box.height + margin * 2 } })
}
const shotRect = async (name, rect) => {
  if (shots) await page.screenshot({ path: join(shots, name), captureBeyondViewport: false, clip: rect })
}
/** The committed row (or Activity) whose text includes `text`; the last match wins. */
const rowWith = async (selector, text) => {
  const handles = await page.$$(`[data-chat-timeline="committed"] ${selector}`)
  let found = null
  for (const handle of handles) if (await handle.evaluate((element, text) => element.textContent.includes(text), text)) found = handle
  assert.ok(found, `${selector} with ${text}`)
  return found
}
const reveal = handle => handle.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
const badgeDisplay = row => row.evaluate(element => {
  const badge = element.querySelector('.foxwarm-reasoning-handoff-float')
  return badge ? getComputedStyle(badge).display : null
})
// Conversation Activities in order; the reply row is the Activity's next sibling.
const activities = () => page.$$('[data-chat-timeline="committed"] [data-timeline-activity]')

test('Conversation shows a reply reasoning badge only while its Activity is open, without touching other rows', async () => {
  await mount('conversation')
  const [alphaActivity, betaActivity] = (await activities()).slice(-2)
  const alphaReply = await rowWith('[data-conversation-body]', 'ALPHA-REPLY')
  const betaReply = await rowWith('[data-conversation-body]', 'BETA-REPLY')
  assert.equal(await alphaReply.evaluate((element, activity) => element.previousElementSibling === activity, alphaActivity), true)
  assert.equal(await badgeDisplay(alphaReply), 'none')
  assert.equal(await badgeDisplay(betaReply), 'none')

  // Record every DOM change while one Activity opens: all of them belong to that Activity.
  await reveal(alphaActivity)
  await page.evaluate(activity => {
    window.__mutations = []
    // The shared height transition pins the Activity's parent slot with an inline style; that is not a render.
    window.__observer = new MutationObserver(records => window.__mutations.push(...records
      .filter(record => !(record.type === 'attributes' && record.attributeName === 'style' && record.target === activity.parentElement))
      .map(record => record.target)))
    window.__observer.observe(document.querySelector('[data-chat-timeline="committed"]'), { subtree: true, childList: true, attributes: true, characterData: true })
    window.__activity = activity
  }, alphaActivity)
  await (await alphaActivity.$('[data-activity-toggle="top"]')).click()
  await page.waitForFunction(activity => activity.dataset.activityExpanded === 'true', {}, alphaActivity)
  await page.waitForSelector('[data-activity-details] .foxwarm-tool-card', { timeout: 5000 })
  await wait(400)
  const outside = await page.evaluate(() => {
    window.__observer.disconnect()
    return window.__mutations.filter(target => !window.__activity.contains(target)).map(target => target.nodeName + ' ' + (target.className || ''))
  })
  assert.deepEqual(outside, [], 'opening an Activity changes nothing outside it')
  assert.equal(await badgeDisplay(alphaReply), 'block')
  assert.equal(await badgeDisplay(betaReply), 'none')
  assert.match(await alphaReply.$eval('.foxwarm-reasoning-handoff-float', element => element.textContent), /321/)
  await shot('1-conversation-badge-expanded-light.png', alphaReply, 40)

  await (await alphaActivity.$('[data-activity-toggle="top"]')).click()
  await page.waitForFunction(activity => activity.dataset.activityExpanded === 'false', {}, alphaActivity)
  assert.equal(await badgeDisplay(alphaReply), 'none')
  await shot('1-conversation-badge-collapsed-light.png', alphaReply, 40)
  assert.ok(betaActivity)

  // Detailed always shows the token count on the reply, before its usage badge.
  await mount('detailed')
  const detailed = await rowWith('[data-search-row]', 'ALPHA-REPLY')
  assert.deepEqual(await detailed.evaluate(element => {
    const tokens = element.querySelector('[data-reply-usage] [data-reasoning-handoff]'), badge = element.querySelector('[data-reply-usage] [data-usage-badge]')
    return { tokens: tokens.textContent.includes('321') && tokens.checkVisibility(), before: tokens.getBoundingClientRect().right <= badge.getBoundingClientRect().left }
  }), { tokens: true, before: true })
  await reveal(detailed)
  await shot('1-detailed-badge-light.png', detailed, 16)
})

/** Hovers a row and clicks its message reference action; returns the copied text and feedback. */
async function copyReference(row, screenshot) {
  await reveal(row)
  await row.hover()
  const button = await row.$('[data-message-reference-copy]')
  assert.ok(button, 'row has a message reference action')
  await page.waitForFunction(element => getComputedStyle(element.parentElement).opacity === '1', {}, button)
  const before = await button.evaluate(element => element.getAttribute('aria-label'))
  if (screenshot) await shot(screenshot, await row.$('.foxwarm-assistant-action-buttons, .foxwarm-user-message-bubble'), 48)
  const count = await page.evaluate(() => window.__copied.length)
  await button.click()
  await page.waitForFunction(count => window.__copied.length > count, {}, count)
  const after = await button.evaluate(element => ({ active: element.dataset.active, label: element.getAttribute('aria-label'), tooltip: element.dataset.tooltip }))
  return { text: await page.evaluate(() => window.__copied.at(-1)), before, after, button }
}

test('message hover actions copy the message reference in Detailed and Conversation, for user and model messages', async () => {
  for (const view of ['detailed', 'conversation']) {
    await mount(view)
    const reply = await rowWith('[data-search-row]', 'ALPHA-REPLY')
    const model = await copyReference(reply, `2-model-hover-actions-${view}-light.png`)
    assert.equal(model.text, 'sessionId=fixture/timeline msg#14')
    assert.equal(model.after.active, 'true')
    assert.notEqual(model.after.label, model.before)
    assert.equal(model.after.tooltip, model.after.label)
    // Same size as the neighbouring copy action.
    const sizes = await model.button.evaluate(element => [element, element.previousElementSibling].map(button => `${button.offsetWidth}x${button.offsetHeight}`))
    assert.equal(sizes[0], sizes[1])

    const user = await rowWith('[data-search-row]', 'Please check beta')
    const copied = await copyReference(user, `2-user-hover-actions-${view}-light.png`)
    assert.equal(copied.text, 'sessionId=fixture/timeline msg#15')
    assert.equal(copied.after.active, 'true')
    if (view === 'conversation') await shot('2-user-copied-light.png', user, 8)

    // Rows without a persisted sequence have no reference action.
    for (const text of ['UNSAVED-ROW']) assert.equal(await (await rowWith('[data-search-row]', text)).$('[data-message-reference-copy]'), null)
    const queued = await page.$$eval('[data-search-row]', rows => rows.filter(row => row.textContent.includes('QUEUED-ROW')).map(row => !!row.querySelector('[data-message-reference-copy]')))
    assert.ok(queued.every(present => !present))
  }
  // The user action group sits beside the bubble and takes no layout space.
  const user = await rowWith('[data-search-row]', 'Please check beta')
  const layout = await user.evaluate(row => {
    const bubble = row.querySelector('.foxwarm-user-message-bubble')
    const group = row.querySelector('.foxwarm-user-action-buttons')
    return { position: getComputedStyle(group).position, right: group.getBoundingClientRect().right, bubbleLeft: bubble.getBoundingClientRect().left }
  })
  assert.equal(layout.position, 'absolute')
  assert.ok(layout.right <= layout.bubbleLeft, JSON.stringify(layout))
})

const cursorAt = (x, y) => page.evaluate((x, y) => {
  const element = document.elementFromPoint(x, y)
  return element ? getComputedStyle(element).cursor : null
}, x, y)

test('usage badges and their panels use the pointer only on controls', async () => {
  await mount('detailed')
  const reply = await rowWith('[data-search-row]', 'ALPHA-REPLY')
  await reveal(reply)
  const badge = await reply.$('[data-usage-badge]')
  assert.equal(await badge.evaluate(element => getComputedStyle(element).cursor), 'pointer')
  assert.deepEqual(await badge.evaluate(element => [...element.querySelectorAll('*')].map(child => getComputedStyle(child).cursor).filter(cursor => cursor !== 'pointer')), [])
  await badge.click()
  const panel = await page.waitForSelector('[data-usage-badge-details]')
  const cursors = await panel.evaluate(element => ({
    panel: getComputedStyle(element).cursor,
    labels: [...element.querySelectorAll('span.uppercase')].map(label => getComputedStyle(label).cursor),
    values: [...element.querySelectorAll('.select-text')].map(value => getComputedStyle(value).cursor),
    copy: getComputedStyle(element.querySelector('[data-usage-seq-copy]')).cursor,
  }))
  assert.equal(cursors.panel, 'default')
  assert.ok(cursors.labels.length >= 6 && cursors.labels.every(cursor => cursor === 'default'), JSON.stringify(cursors))
  assert.ok(cursors.values.length >= 6 && cursors.values.every(cursor => cursor === 'text'), JSON.stringify(cursors))
  assert.equal(cursors.copy, 'pointer')
  // The Seq copy uses the same reference form as the message action.
  await (await panel.$('[data-usage-seq-copy]')).click()
  await page.waitForFunction(() => window.__copied.at(-1) === 'sessionId=fixture/timeline msg#14')
  // The gaps between rows and the panel padding show the default cursor too.
  const box = await panel.boundingBox()
  assert.equal(await cursorAt(box.x + 3, box.y + box.height / 2), 'default')
  assert.equal(await cursorAt(box.x + box.width / 2, box.y + 2), 'default')
  // Presses on the panel body keep it open; the badge stays the toggle.
  await page.mouse.click(box.x + 8, box.y + box.height / 2)
  assert.ok(await page.$('[data-usage-badge-details]'))
  assert.equal(await badge.evaluate(element => element.getAttribute('aria-expanded')), 'true')
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') {
      await mount('detailed', 'dark')
      const darkReply = await rowWith('[data-search-row]', 'ALPHA-REPLY')
      await reveal(darkReply)
      await (await darkReply.$('[data-usage-badge]')).click()
      await page.waitForSelector('[data-usage-badge-details]')
    }
    const open = await page.$('[data-usage-badge-details]')
    const panelBox = await open.boundingBox()
    const trigger = await (await rowWith('[data-search-row]', 'ALPHA-REPLY')).$('[data-usage-badge]')
    const triggerBox = await trigger.boundingBox()
    const top = Math.min(panelBox.y, triggerBox.y)
    const left = Math.min(panelBox.x, triggerBox.x)
    await shotRect(`3-usage-panel-${theme}.png`, { x: Math.max(0, left - 260), y: Math.max(0, top - 16), width: Math.max(panelBox.x + panelBox.width, triggerBox.x + triggerBox.width) - left + 280, height: Math.max(panelBox.y + panelBox.height, triggerBox.y + triggerBox.height) - top + 32 })
  }
  await (await (await rowWith('[data-search-row]', 'ALPHA-REPLY')).$('[data-usage-badge]')).click()
  await page.waitForFunction(() => !document.querySelector('[data-usage-badge-details]'))
})

const metrics = () => page.evaluate(() => {
  const scroller = document.querySelector('.foxwarm-chat-messages')
  return { scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, timeline: document.querySelector('[data-chat-timeline="committed"]').getBoundingClientRect().height }
})

test('an Activity usage panel overlays the timeline, follows its trigger and closes like the message usage panel', async () => {
  for (const theme of ['light', 'dark']) {
    await mount('conversation', theme)
    const activity = (await activities()).at(-2)
    await activity.evaluate(element => element.scrollIntoView({ block: 'start', behavior: 'instant' }))
    // Leave the scroller's top edge so the trigger has room to move.
    await page.mouse.move(300, 400)
    await page.mouse.wheel({ deltaY: -120 })
    await wait(300)
    const trigger = await activity.$('[data-conversation-usage-toggle]')
    assert.equal(await trigger.evaluate(element => getComputedStyle(element).cursor), 'pointer')
    const before = await metrics()
    const nextTop = await activity.evaluate(element => element.nextElementSibling.getBoundingClientRect().top)
    await trigger.click()
    const panel = await page.waitForSelector('[data-conversation-usage-details]')
    await wait(100)
    assert.deepEqual(await metrics(), before, 'opening changes neither layout nor scroll position')
    assert.equal(await activity.evaluate(element => element.nextElementSibling.getBoundingClientRect().top), nextTop)
    assert.equal(await panel.evaluate(element => !!element.closest('.foxwarm-chat-messages')), false, 'the scroller cannot clip the panel')
    const placement = async () => {
      const [panelBox, triggerBox] = [await panel.boundingBox(), await trigger.boundingBox()]
      return { gap: Math.round(panelBox.y - (triggerBox.y + triggerBox.height)), right: Math.round(panelBox.x + panelBox.width - (triggerBox.x + triggerBox.width)), top: panelBox.y }
    }
    const opened = await placement()
    assert.ok(opened.gap > 0 && opened.gap < 12 && Math.abs(opened.right) <= 1, JSON.stringify(opened))
    // Overlapping the reply below it, and drawn above it.
    const covered = await panel.evaluate(element => {
      const box = element.getBoundingClientRect()
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height - 4)
      return element.contains(hit)
    })
    assert.equal(covered, true)
    const cursors = await panel.evaluate(element => ({
      panel: getComputedStyle(element).cursor,
      labels: [...element.querySelectorAll(':scope > div > span:first-child')].map(label => getComputedStyle(label).cursor),
      values: [...element.querySelectorAll('.select-text')].map(value => getComputedStyle(value).cursor),
      copy: getComputedStyle(element.querySelector('[data-usage-seq-copy]')).cursor,
    }))
    assert.equal(cursors.panel, 'default')
    assert.ok(cursors.labels.every(cursor => cursor === 'default') && cursors.values.every(cursor => cursor === 'text') && cursors.copy === 'pointer', JSON.stringify(cursors))
    // An Activity covering several requests copies their range.
    await (await panel.$('[data-usage-seq-copy]')).click()
    await page.waitForFunction(() => window.__copied.at(-1) === 'sessionId=fixture/timeline msg#12-14')
    const panelBox = await panel.boundingBox()
    const activityBox = await activity.boundingBox()
    await shotRect(`4-activity-usage-panel-${theme}.png`, { x: Math.max(0, activityBox.x - 16), y: Math.max(0, activityBox.y - 16), width: activityBox.width + 32, height: panelBox.y + panelBox.height - activityBox.y + 140 })

    // Scrolling moves the panel with its trigger.
    await page.mouse.move(200, 300)
    await page.mouse.wheel({ deltaY: -80 })
    await page.waitForFunction(top => document.querySelector('[data-conversation-usage-details]').getBoundingClientRect().y > top + 20, {}, opened.top)
    await wait(100)
    const moved = await placement()
    assert.equal(moved.gap, opened.gap)
    assert.equal(moved.right, opened.right)
    const scrolled = await metrics()

    // A press on the panel keeps it; Escape closes it without moving the timeline.
    const box = await panel.boundingBox()
    await page.mouse.click(box.x + 6, box.y + box.height / 2)
    assert.ok(await page.$('[data-conversation-usage-details]'))
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-conversation-usage-details]'))
    assert.deepEqual(await metrics(), scrolled)
    // The trigger toggles, and an outside press closes, as for the message usage panel.
    await trigger.click()
    await page.waitForSelector('[data-conversation-usage-details]')
    await trigger.click()
    await page.waitForFunction(() => !document.querySelector('[data-conversation-usage-details]'))
    await trigger.click()
    await page.waitForSelector('[data-conversation-usage-details]')
    await page.mouse.click(40, 120)
    await page.waitForFunction(() => !document.querySelector('[data-conversation-usage-details]'))
    assert.deepEqual(await metrics(), scrolled)
  }

  // The last Activity sits near the composer: its panel flips or stays inside the window.
  const last = (await activities()).at(-1)
  await reveal(last)
  await (await last.$('[data-conversation-usage-toggle]')).click()
  const panel = await page.waitForSelector('[data-conversation-usage-details]')
  const box = await panel.boundingBox()
  const viewport = page.viewport()
  assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, JSON.stringify(box))
  await page.keyboard.press('Escape')
})
