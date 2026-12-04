import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import { fileURLToPath } from 'node:url'

const chromiumPath = process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium'
const chatEntry = fileURLToPath(new URL('../src/components/Chat.tsx', import.meta.url))
const packageDir = fileURLToPath(new URL('..', import.meta.url))
const assetsDirectory = new URL('../dist/assets/', import.meta.url)
let browser
let page
let server
let fixtureUrl

async function buildFixtureBundle() {
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from ${JSON.stringify(chatEntry)}
    import { initializeThemeRuntime, setThemeSelection } from './src/theme/runtime'
    initializeThemeRuntime()
    window.setFixtureTheme = (theme) => setThemeSelection({
      themeId: theme === '550a' ? 'foxwarm.550a' : 'foxwarm.default',
      colorMode: theme === 'dark' ? 'dark' : 'light',
    })
    const allMessages = Array.from({ length: 1200 }, (_, index) => ({
      role: index === 600 ? 'user' : index === 1198 || index === 1199 ? 'model' : index === 1197 ? 'tool' : index % 4 === 0 ? 'user' : index % 4 === 1 ? 'model' : 'tool',
      parts: index === 600 ? [{ system: '<foxwarm-system kind="time" />' }] : index === 1198 ? [{ thinking: 'persisted reasoning '.repeat(6) }, { text: 'model card content '.repeat(8) }] : index === 1199 ? [{ text: 'model card content '.repeat(8) }] : index === 1197 ? [{ functionResponse: { tool_use_id: 'orphan-error', name: 'edit', response: { error: 'failed' } } }] : index % 4 === 1 ? [{ functionCall: { id: 'call-' + index, name: 'read', args: { filePath: '/tmp/' + index } } }] : index % 4 === 2 ? [{ functionResponse: { tool_use_id: 'call-' + (index - 1), name: 'read', response: { output: 'ok ' + index } } }] : [{ text: 'committed message ' + index + ' content '.repeat(8) }],
      modelVisible: index === 600 ? false : undefined,
      __meta: { seq: index + 1, timestamp: 1000 + index, ...(index % 4 === 1 ? { usage: { inputTokens: 700, cachedTokens: 100, outputTokens: 20 } } : {}) },
    }))
    window.fetch = async (input) => {
      const url = String(input)
      if (url.includes('/history/turns')) return new Response(JSON.stringify({ turns: allMessages.filter(message => message.role === 'user' && message.modelVisible !== false).map(message => ({ seq: message.__meta.seq, timestamp: message.__meta.timestamp, kind: 'user', preview: message.parts[0].text })), latestSeq: 1200 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/history')) { const params = new URL(location.href).searchParams; const compact = params.get('compact') === '1' || params.get('short') === '1'; const messages = compact ? allMessages.slice(-101).map(message => message.__meta.seq === 1101 ? { ...message, modelVisible: false } : message) : allMessages; const persistentMemorySnapshot = params.get('snapshot') === '1' ? 'expanded persistent snapshot '.repeat(800) : undefined; return new Response(JSON.stringify({ session: { id: 'fixture/main', busy: true, runtimeState: { state: 'requesting-model' }, queueLength: 0, modelKey: 'fixture/model' }, messages, persistentMemorySnapshot, memorySize: persistentMemorySnapshot ? { bytes: 21600, estimatedTokens: 7128, contextFraction: 7128 / (Number(params.get('contextLimit')) || 1000), thresholdFraction: .15, overThreshold: 7128 > (Number(params.get('contextLimit')) || 1000) * .15 } : undefined, queuedMessages: [], queueLength: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } }) }
      if (url.includes('/models')) { const params = new URL(location.href).searchParams; const contextLimit = params.get('unknownFree') === '1' ? null : Number(params.get('contextLimit')) || 1000; return new Response(JSON.stringify({ models: [{ key: 'fixture/model', contextLimit }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }) }
      if (url.includes('/asr/status')) return new Response(JSON.stringify({ configured: false, available: false }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response('{}', { status: 404 })
    }
    class FixtureWebSocket { static CLOSED = 3; static instances = []; constructor() { this.readyState = 0; this.sessionId = 'fixture/main'; FixtureWebSocket.instances.push(this); queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) } close() { this.readyState = FixtureWebSocket.CLOSED } send(raw) { const payload = JSON.parse(raw); if (payload.type !== 'set-subscriptions') return; this.sessionId = payload.sessionIds[0] || this.sessionId; queueMicrotask(() => { this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: Object.fromEntries(payload.sessionIds.map(id => [id, id])) }); this.emit({ type: 'subscriptions-applied', revision: payload.revision }) }) } emit(payload) { const message = payload.type === 'session-event' ? { ...payload, sessionId: this.sessionId } : payload; this.onmessage?.({ data: JSON.stringify(message) }) } }
    window.WebSocket = FixtureWebSocket
    window.appendFixtureStream = () => FixtureWebSocket.instances.at(-1)?.emit({ type: 'session-event', event: { type: 'model-stream-update', streamId: 'stream', text: 'streaming '.repeat(100) } })
    const root = createRoot(document.getElementById('root'))
    window.renderScrollbarChat = (timelineView = 'detailed', historyMode, fullWidth = true) => root.render(React.createElement(Chat, {
      sessionId: 'fixture/main', canonicalSessionId: 'fixture/main', sessionDisplayName: 'Fixture', timelineView, historyMode, fullWidth,
    }))
    window.renderScrollbarChat()
  `
  const result = await build({ stdin: { contents: source, resolveDir: packageDir, sourcefile: 'context-scrollbar-fixture.tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  return result.outputFiles[0].text
}

async function mount(width = 1000, contextLimit = 1000, height = 720, compact = false, short = false, unknownFree = false, snapshot = false) {
  if (page && !page.isClosed()) await page.close()
  page = await browser.newPage()
  await page.setViewport({ width, height, isMobile: width < 768, hasTouch: width < 768, deviceScaleFactor: 1 })
  await page.goto(`${fixtureUrl}?contextLimit=${contextLimit}${compact ? '&compact=1' : ''}${short ? '&short=1' : ''}${unknownFree ? '&unknownFree=1' : ''}${snapshot ? '&snapshot=1' : ''}`, { waitUntil: 'load' })
  await page.waitForSelector('.foxwarm-chat-messages')
  if (width >= 768) {
    await page.waitForSelector('.foxwarm-context-scrollbar')
  }
}

before(async () => {
  const cssAsset = (await readdir(assetsDirectory)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssAsset, 'build packages/webui before running the context scrollbar browser test')
  const [css, bundle] = await Promise.all([readFile(new URL(cssAsset, assetsDirectory), 'utf8'), buildFixtureBundle()])
  server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    const compactFixtureCss = req.url?.includes('compact=1') ? '.foxwarm-chat-messages-content{height:1px!important;min-height:0!important;overflow:hidden!important}[data-chat-message-anchor-key]{height:1px!important;min-height:0!important;overflow:hidden!important;margin:0!important;padding:0!important}' : ''
    const snapshotFixtureCss = req.url?.includes('snapshot=1') ? '[data-context-scrollbar-anchor-key="persistent-memory-snapshot"]{min-height:1600px!important}' : ''
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;width:100%;height:100%;overflow:hidden}.foxwarm-chat-root>header{flex:0 0 48px}.foxwarm-chat-root form{display:none}[data-chat-message-anchor-key]{min-height:64px}[data-chat-message-anchor-key="seq-local-1001"]{min-height:480px}${compactFixtureCss}${snapshotFixtureCss}</style></head><body><div id="root"></div><script>${bundle}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: chromiumPath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
})

after(async () => { await browser?.close(); await new Promise(resolve => server?.close(resolve)) })

// The thumb follows native scroll in the frame that paints it; read it after that frame.
const renderedFrame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

test('desktop reserves a flush 20px scrollbar whose history spans the full track beside a usage label', async () => {
  await mount()
  const state = await page.evaluate(() => {
    const shell = document.querySelector('.foxwarm-context-scrollbar-shell')
    const container = document.querySelector('.foxwarm-chat-messages')
    const segments = [...document.querySelectorAll('.foxwarm-context-scrollbar-segment')]
    const used = document.querySelector('.foxwarm-context-scrollbar-used').getBoundingClientRect()
    const label = document.querySelector('.foxwarm-context-scrollbar-info-button')
    const shellRect = shell.getBoundingClientRect()
    const containerRect = container.getBoundingClientRect()
    const trackRect = document.querySelector('.foxwarm-context-scrollbar').getBoundingClientRect()
    const thumb = document.querySelector('.foxwarm-context-scrollbar-viewport')
    const content = document.querySelector('.foxwarm-chat-messages-content')
    return { shellWidth: getComputedStyle(shell).width, trackWidth: `${trackRect.width}px`, shellBackground: getComputedStyle(shell).backgroundColor, contentToTrackGap: trackRect.left - content.getBoundingClientRect().right, trackToContainerRight: containerRect.right - trackRect.right, scrollbarWidth: getComputedStyle(container).scrollbarWidth, segments: segments.length, tones: segments.map(x => x.className), usedTop: used.top - trackRect.top, usedBottom: trackRect.bottom - used.bottom, usedWidth: used.width, labelTop: label.getBoundingClientRect().top - trackRect.bottom, labelText: label.textContent, labelName: label.getAttribute('aria-label'), turnTicks: document.querySelectorAll('.foxwarm-context-scrollbar-turn').length, free: !!document.querySelector('.foxwarm-context-scrollbar-free'), thumbRadius: getComputedStyle(thumb).borderRadius, leftMargin: trackRect.left - shellRect.left, bottomMargin: shellRect.bottom - trackRect.bottom, rightInset: shellRect.right - trackRect.right, thumbBackground: getComputedStyle(thumb).backgroundColor }
  })
  assert.equal(state.shellWidth, '20px')
  assert.equal(state.trackWidth, '20px')
  assert.equal(state.scrollbarWidth, 'none')
  assert.ok(state.contentToTrackGap >= 15.5, 'the column keeps its outer gutter before the minimap')
  assert.ok(Math.abs(state.trackToContainerRight) <= 0.1, 'track reaches the scroll container outer right edge')
  assert.ok(state.segments > 800, 'full history should be represented before all rows mount')
  assert.ok(state.tones.some(tone => tone.includes('tool-success')))
  assert.ok(state.tones.some(tone => tone.includes('user')))
  assert.ok(Math.abs(state.usedTop) <= 0.1 && Math.abs(state.usedBottom) <= 0.1, 'committed history spans the full track height in token scale')
  assert.equal(state.usedWidth, 2, 'categories form a 2px hairline beside the thumb')
  assert.equal(state.free, false, 'free capacity is not part of the track')
  assert.ok(state.labelTop >= 0, 'the usage label sits below the track')
  assert.match(state.labelText, /^\d+%$/)
  assert.match(state.labelName, /^Context usage \d+%, show details$/)
  assert.ok(state.turnTicks > 200, 'turn ticks are shared with the Conversation turn scrollbar')
  assert.equal(state.thumbRadius, '4px')
  assert.equal(state.shellBackground, 'rgba(0, 0, 0, 0)')
  assert.ok(Math.abs(state.leftMargin) <= 0.1)
  assert.ok(Math.abs(state.bottomMargin - 22) <= 0.1, 'the track leaves room for the usage label')
  assert.ok(Math.abs(state.rightInset) <= 0.1, 'track should be flush to the gutter right edge')
  await page.hover('.foxwarm-context-scrollbar-viewport')
  // Hover styling applies at the next rendered frame and then eases in; wait for it to start.
  await page.waitForFunction(rest => getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-viewport')).backgroundColor !== rest, { timeout: 5000 }, state.thumbBackground)
  const hoverBackground = await page.$eval('.foxwarm-context-scrollbar-viewport', element => getComputedStyle(element).backgroundColor)
  assert.notEqual(hoverBackground, state.thumbBackground, 'overlay thumb should visibly brighten on hover')
})

test('click and drag drive native scroll and detach streaming follow without a second scroller', async () => {
  await mount()
  const gutter = await page.$('.foxwarm-context-scrollbar')
  const box = await gutter.boundingBox()
  await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.8)
  await new Promise(resolve => setTimeout(resolve, 80))
  const centeredThumb = await page.$eval('.foxwarm-context-scrollbar-viewport', element => {
    const rect = element.getBoundingClientRect()
    return { center: rect.top + rect.height / 2, top: rect.top }
  })
  assert.ok(Math.abs(centeredThumb.center - (box.y + box.height * 0.8)) < 4, 'outside click places the measured thumb center despite changing row/token density')
  const afterClick = await page.$eval('.foxwarm-chat-messages', element => ({ top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight }))
  assert.ok(afterClick.top > 0)
  const thumb = await page.$('.foxwarm-context-scrollbar-viewport')
  const thumbBox = await thumb.boundingBox()
  assert.ok(thumbBox.height > 1, 'fixture viewport marker should be directly draggable')
  const grabFraction = 1 / 3
  await page.mouse.move(thumbBox.x + thumbBox.width / 2, thumbBox.y + thumbBox.height * grabFraction)
  await page.mouse.down()
  const afterThumbDown = await page.$eval('.foxwarm-chat-messages', element => element.scrollTop)
  assert.ok(Math.abs(afterThumbDown - afterClick.top) < 1, 'grabbing the existing viewport marker must not jump')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.65, { steps: 4 })
  await page.mouse.up()
  const afterDrag = await page.$eval('.foxwarm-chat-messages', element => element.scrollTop)
  assert.notEqual(afterDrag, afterClick.top)
  await renderedFrame()
  const draggedThumb = await page.$eval('.foxwarm-context-scrollbar-viewport', element => {
    const rect = element.getBoundingClientRect()
    return { point: rect.top + rect.height / 3 }
  })
  assert.ok(Math.abs(draggedThumb.point - (box.y + box.height * 0.65)) < 4, 'drag preserves the grabbed one-third thumb position despite variable thumb height')
  await page.evaluate(() => window.appendFixtureStream())
  await new Promise(resolve => setTimeout(resolve, 40))
  const afterStream = await page.$eval('.foxwarm-chat-messages', element => element.scrollTop)
  assert.ok(Math.abs(afterStream - afterDrag) < 3, 'custom navigation must retain existing follow-detach behavior')

  // A long history draws its short logical span at the minimum thumb height. Grabbing the drawn
  // thumb below that span is still a grab: the thumb neither jumps nor slips under the pointer.
  const drawn = await page.$eval('.foxwarm-context-scrollbar-viewport', element => {
    const rect = element.getBoundingClientRect()
    return { logical: Number.parseFloat(element.style.height) / 100 * element.parentElement.clientHeight, top: rect.top, height: rect.height }
  })
  assert.ok(drawn.logical < drawn.height * 0.6, 'fixture draws a short logical span at the minimum thumb height')
  const lowGrab = 0.85
  await page.mouse.move(box.x + box.width / 2, drawn.top + drawn.height * lowGrab)
  await page.mouse.down()
  const afterLowDown = await page.$eval('.foxwarm-chat-messages', element => element.scrollTop)
  assert.ok(Math.abs(afterLowDown - afterStream) < 1, 'grabbing the drawn thumb below its logical span must not jump')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.8, { steps: 4 })
  await page.mouse.up()
  await renderedFrame()
  const lowDragged = await page.$eval('.foxwarm-context-scrollbar-viewport', (element, grab) => {
    const rect = element.getBoundingClientRect()
    return rect.top + rect.height * grab
  }, lowGrab)
  assert.ok(Math.abs(lowDragged - (box.y + box.height * 0.8)) < 2, 'drag keeps the grabbed point of the drawn thumb under the pointer')
})

test('track remains sticky inside the native timeline scroll chain for wheel and trackpad gestures', async () => {
  await mount()
  const track = await page.$('.foxwarm-context-scrollbar')
  const box = await track.boundingBox()
  await page.$eval('.foxwarm-chat-messages', element => { element.scrollTop = element.scrollHeight - element.clientHeight })
  const before = await page.$eval('.foxwarm-chat-messages', element => ({ top: element.scrollTop, page: window.scrollY }))
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel({ deltaY: -240 })
  await new Promise(resolve => setTimeout(resolve, 80))
  const after = await page.$eval('.foxwarm-chat-messages', element => ({ top: element.scrollTop, page: window.scrollY }))
  assert.ok(after.top < before.top, 'wheel over the track natively scrolls the timeline')
  assert.equal(after.page, before.page, 'wheel remains in the timeline scroll chain rather than scrolling the page')
})

test('a tall persistent snapshot has its own ContextScrollbar anchor and keeps a nonzero viewport thumb', async () => {
  await mount(1000, 50000, 720, false, false, false, true)
  const scrollerBox = await (await page.$('.foxwarm-chat-messages')).boundingBox()
  await page.mouse.move(scrollerBox.x + scrollerBox.width / 2, scrollerBox.y + scrollerBox.height / 2)
  await page.mouse.wheel({ deltaY: -200 })
  await page.waitForSelector('button[aria-label="Scroll to top"]')
  await page.click('button[aria-label="Scroll to top"]')
  // The opening window mounts the newest rows; the top of the history mounts the snapshot.
  const snapshot = await page.waitForSelector('[data-context-scrollbar-anchor-key="persistent-memory-snapshot"]')
  assert.equal(await snapshot.evaluate(element => element.getAttribute('data-chat-message-anchor-key')), null, 'snapshot remains excluded from generic Chat viewport persistence')
  await page.waitForFunction(() => {
    const container = document.querySelector('.foxwarm-chat-messages')
    const snapshotAnchor = document.querySelector('[data-context-scrollbar-anchor-key="persistent-memory-snapshot"]')
    const firstMessage = document.querySelector('[data-chat-message-anchor-key="seq-local-1"]')
    return container?.scrollTop === 0 && snapshotAnchor?.getBoundingClientRect().height >= 1600 && !!firstMessage
      && document.querySelector('.foxwarm-context-scrollbar-viewport')?.getBoundingClientRect().height > 1
  })
  const initial = await page.$eval('.foxwarm-context-scrollbar-viewport', element => ({ top: element.getBoundingClientRect().top, height: element.getBoundingClientRect().height }))
  assert.ok(initial.height > 1, 'both viewport edges inside the snapshot still interpolate a positive thumb span')
  await page.$eval('.foxwarm-chat-messages', element => { element.scrollTop = 200; element.dispatchEvent(new Event('scroll')) })
  await new Promise(resolve => setTimeout(resolve, 80))
  const afterScroll = await page.$eval('.foxwarm-context-scrollbar-viewport', element => ({ top: element.getBoundingClientRect().top, height: element.getBoundingClientRect().height }))
  assert.ok(afterScroll.top > initial.top, 'snapshot-local boundary mapping advances as the native viewport scrolls')
  assert.ok(afterScroll.height > 1)
  for (const view of ['detailed', 'grouped']) {
    await page.evaluate(view => window.renderScrollbarChat(view, 'active'), view)
    await page.$eval('.foxwarm-chat-messages', element => { element.scrollTop = element.scrollHeight; element.dispatchEvent(new Event('scroll')) })
    await page.waitForFunction(() => document.querySelector('.foxwarm-context-scrollbar-viewport').getBoundingClientRect().top > document.querySelector('[data-context-category="snapshot"]').getBoundingClientRect().bottom)
    const segment = await page.$('[data-context-category="snapshot"]')
    const box = await segment.boundingBox()
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await page.waitForFunction(() => {
      const container = document.querySelector('.foxwarm-chat-messages').getBoundingClientRect()
      const anchor = document.querySelector('[data-context-scrollbar-anchor-key="persistent-memory-snapshot"]').getBoundingClientRect()
      return anchor.top <= container.top + 2 && anchor.bottom > container.top + 2
    })
  }
  await page.evaluate(() => window.renderScrollbarChat('conversation', 'active'))
  await page.waitForSelector('[data-context-scrollbar-anchor-key="persistent-memory-snapshot"]', { hidden: true })
  assert.equal(await page.$('.foxwarm-context-scrollbar'), null)
  await page.evaluate(() => window.renderScrollbarChat('detailed', 'continuous'))
  await page.waitForSelector('.foxwarm-context-scrollbar')
  assert.equal(await page.$('[data-context-scrollbar-anchor-key="persistent-memory-snapshot"]'), null, 'continuous history does not insert the active-context snapshot')
})

test('scrollbar stays opaque, strengthens its thumb on hover, and keeps an intermediate pressed state', async () => {
  await mount()
  const initial = await page.evaluate(() => ({
    shellOpacity: getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-shell')).opacity,
    thumb: getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-viewport')).backgroundColor,
    thumbRadius: getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-viewport')).borderRadius,
  }))
  assert.equal(initial.shellOpacity, '1')
  assert.equal(initial.thumb, 'rgba(0, 0, 0, 0.38)')
  assert.equal(initial.thumbRadius, '4px')

  await page.hover('.foxwarm-context-scrollbar-viewport')
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-viewport')).backgroundColor === 'rgba(0, 0, 0, 0.56)')
  const hovered = await page.evaluate(() => ({
    shellOpacity: getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-shell')).opacity,
    thumb: getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-viewport')).backgroundColor,
  }))
  assert.equal(hovered.shellOpacity, '1')
  assert.equal(hovered.thumb, 'rgba(0, 0, 0, 0.56)')

  const thumb = await page.$('.foxwarm-context-scrollbar-viewport')
  const box = await thumb.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x - 40, box.y + box.height / 2)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-viewport')).backgroundColor === 'rgba(0, 0, 0, 0.47)')
  const pressed = await page.$eval('.foxwarm-context-scrollbar-shell', shell => ({ opacity: getComputedStyle(shell).opacity, dragging: shell.getAttribute('data-context-scrollbar-dragging'), thumb: getComputedStyle(shell.querySelector('.foxwarm-context-scrollbar-viewport')).backgroundColor }))
  assert.equal(pressed.dragging, 'true')
  assert.equal(pressed.opacity, '1')
  assert.equal(pressed.thumb, 'rgba(0, 0, 0, 0.47)', 'pressed thumb stays between resting and hover fills without dimming the overview itself')
  await page.mouse.up()
  await page.mouse.move(1, 1)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-viewport')).backgroundColor === 'rgba(0, 0, 0, 0.38)')
  await page.evaluate(() => window.setFixtureTheme('dark'))
  await page.mouse.move(1, 1)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-viewport')).backgroundColor === 'rgba(255, 255, 255, 0.38)')
  assert.equal(await page.$eval('.foxwarm-context-scrollbar-viewport', element => getComputedStyle(element).backgroundColor), 'rgba(255, 255, 255, 0.38)', 'dark color mode keeps the approved white resting thumb')
  await page.hover('.foxwarm-context-scrollbar-viewport')
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-viewport')).backgroundColor === 'rgba(255, 255, 255, 0.56)')
  assert.equal(await page.$eval('.foxwarm-context-scrollbar-viewport', element => getComputedStyle(element).backgroundColor), 'rgba(255, 255, 255, 0.56)', 'dark color mode keeps the approved white hover thumb')
})

test('explicit top action expands lazy history before reaching the true first row', async () => {
  await mount(1000, 1000, 720, false, true)
  assert.equal(await page.$('[data-chat-message-anchor-key="seq-local-1100"]'), null, 'fixture starts with only the recent lazy subset')
  const scrollerBox = await (await page.$('.foxwarm-chat-messages')).boundingBox()
  await page.mouse.move(scrollerBox.x + scrollerBox.width / 2, scrollerBox.y + scrollerBox.height / 2)
  await page.mouse.wheel({ deltaY: -200 })
  await page.waitForSelector('button[aria-label="Scroll to top"]')
  await page.click('button[aria-label="Scroll to top"]')
  await page.waitForSelector('[data-chat-message-anchor-key="seq-local-1100"]')
  assert.equal(await page.$eval('.foxwarm-chat-messages', element => element.scrollTop), 0)
})

test('a non-scrollable initial lazy subset proactively expands hidden history', async () => {
  await mount(1000, 1000, 720, true)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(await page.$('[data-chat-message-anchor-key="seq-local-1100"]'), 'the one hidden older row becomes mounted without a scroll event')
})

test('with free capacity measured, the thumb still reaches the track end at the latest message', async () => {
  await mount(1000, 50000, 720, false, true)
  await page.$eval('.foxwarm-chat-messages', element => { element.scrollTop = element.scrollHeight - element.clientHeight })
  await new Promise(resolve => setTimeout(resolve, 80))
  const state = await page.evaluate(() => {
    const track = document.querySelector('.foxwarm-context-scrollbar').getBoundingClientRect()
    const thumb = document.querySelector('.foxwarm-context-scrollbar-viewport').getBoundingClientRect()
    return { thumbBottom: thumb.bottom, trackBottom: track.bottom, label: document.querySelector('.foxwarm-context-scrollbar-info-button').textContent }
  })
  assert.ok(Number.parseInt(state.label) < 100, 'fixture exposes measured free context')
  assert.ok(Math.abs(state.thumbBottom - state.trackBottom) <= 1, 'free capacity leaves the track: the latest message is its end')
})

test('zero-token display-only user rows keep the viewport thumb at both viewport boundaries', async () => {
  await mount(1000, 1000, 720, false, true)
  const track = await page.$('.foxwarm-context-scrollbar')
  const box = await track.boundingBox()
  await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.5)
  await page.waitForSelector('[data-chat-message-anchor-key="seq-local-1101"]')
  for (const boundary of ['top', 'bottom']) {
    await page.$eval('.foxwarm-chat-messages', (container, boundary) => {
      const row = document.querySelector('[data-chat-message-anchor-key="seq-local-1101"]')
      const rowTop = row.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
      container.scrollTop = boundary === 'top'
        ? rowTop + 8
        : rowTop - container.clientHeight + 56
      container.dispatchEvent(new Event('scroll'))
    }, boundary)
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.notEqual(await page.$('.foxwarm-context-scrollbar-viewport'), null, `thumb remains rendered when viewport ${boundary} is in a zero-token row`)
  }
})

test('info control exposes a stable legend without starting track navigation or native drag', async () => {
  await mount(1000, 50000, 720, false, true)
  const info = '.foxwarm-context-scrollbar-info-button'
  await page.hover(info)
  const legend = await page.$$eval('.foxwarm-context-scrollbar-legend-row', rows => rows.map(row => ({ text: row.textContent.replace(/\s+/g, ' ').trim(), label: row.querySelector('.foxwarm-context-scrollbar-legend-label')?.textContent })))
  assert.equal(legend.length, 7)
  assert.deepEqual(legend.map(row => row.label), [
    'system prompt snapshot',
    'system events',
    'tool calls',
    'user prompts',
    'model reasoning',
    'model contents',
    'free context',
  ])
  assert.ok(legend.every(row => /\d+\.\dK \(\d+%\)$/.test(row.text)))
  const percentages = legend.map(row => Number(row.text.match(/\((\d+)%\)$/)?.[1]))
  assert.ok(Math.abs(percentages.reduce((sum, percentage) => sum + percentage, 0) - 100) <= 1, 'occupied categories and free capacity share one visual capacity denominator')
  const displayedTokens = legend.map(row => Number(row.text.match(/(\d+\.\d)K/)?.[1]) * 1000)
  assert.ok(Math.abs(displayedTokens.reduce((sum, tokens) => sum + tokens, 0) - 50000) <= 500, 'occupied display tokens plus free tokens represent the provider capacity')
  assert.ok(displayedTokens.at(-1) > 0 && percentages.at(-1) > 0, 'fixture has substantial measured free capacity')
  const summary = await page.$eval('.foxwarm-context-scrollbar-usage-summary', element => element.textContent)
  assert.match(summary, /^\d+\.\dK of 50\.0K used$/)
  const barShare = await page.$$eval('.foxwarm-context-scrollbar-usage-bar > span', spans => spans.reduce((sum, span) => sum + Number.parseFloat(span.style.width), 0))
  assert.ok(Math.abs(barShare - (100 - percentages.at(-1))) <= 1, 'the stacked bar fills the used share; the rest is free')
  await page.focus(info)
  assert.equal(await page.$eval('.foxwarm-context-scrollbar-tooltip', element => getComputedStyle(element).display), 'grid')
  const before = await page.$eval('.foxwarm-chat-messages', element => element.scrollTop)
  await page.click(info)
  assert.equal(await page.$eval('.foxwarm-chat-messages', element => element.scrollTop), before)
  const prevented = await page.$eval('.foxwarm-context-scrollbar', element => {
    const event = new DragEvent('dragstart', { bubbles: true, cancelable: true })
    element.dispatchEvent(event)
    return event.defaultPrevented
  })
  assert.equal(prevented, true)
})

test('free tooltip is explicitly unknown when provider capacity is unavailable', async () => {
  await mount(1000, 1000, 720, false, true, true)
  await page.hover('.foxwarm-context-scrollbar-info-button')
  const freeValue = await page.$eval('.foxwarm-context-scrollbar-legend-row:last-child .foxwarm-context-scrollbar-legend-value', element => element.textContent)
  assert.equal(freeValue, 'unknown')
})

test('right-click vertical-scale menu persists and changes overview geometry coherently', async () => {
  await mount(1000, 1000, 720, false, true)
  const track = await page.$('.foxwarm-context-scrollbar')
  const box = await track.boundingBox()
  const before = await page.$eval('.foxwarm-context-scrollbar-segment', element => element.getBoundingClientRect().height)
  const beforeScroll = await page.$eval('.foxwarm-chat-messages', element => element.scrollTop)
  await page.$eval('.foxwarm-context-scrollbar-shell', (element, point) => {
    const track = element.querySelector('.foxwarm-context-scrollbar')
    track?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2, clientX: point.x, clientY: point.y }))
    element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: point.x, clientY: point.y }))
  }, { x: box.x + box.width / 2, y: box.y + box.height / 2 })
  await page.waitForSelector('[role="menu"] [role="menuitemcheckbox"]')
  assert.equal(await page.$eval('.foxwarm-chat-messages', element => element.scrollTop), beforeScroll, 'right-click opens the menu without context navigation')
  const labels = await page.$$eval('[role="menu"] :is([role="menuitemradio"], [role="menuitemcheckbox"])', buttons => buttons.map(button => button.textContent.trim()))
  assert.deepEqual(labels, ['Token count', 'Token count (logarithmic)', 'Rendered height', 'Show scrollbar', 'Show minimap'])
  // Scales are one choice; display parts are independent toggles under their own headers.
  assert.equal((await page.$$('[role="menu"] [role="menuitemradio"]')).length, 3)
  assert.deepEqual(await page.$$eval('[role="menu"] [data-context-menu-header]', items => items.map(item => item.textContent)), ['Scale', 'Display'])
  const initialDisplayChecks = await page.$$eval('[role="menu"] [role="menuitemcheckbox"]', buttons => buttons.map(button => ({ checked: button.getAttribute('aria-checked'), hasCheck: !!button.querySelector('[data-context-menu-mark] svg'), disabled: button.disabled })))
  assert.deepEqual(initialDisplayChecks, [{ checked: 'false', hasCheck: false, disabled: false }, { checked: 'true', hasCheck: true, disabled: true }], 'minimap-only is the normalized default and its sole enabled option is protected')
  await page.click('[role="menu"] button:nth-of-type(3)')
  const after = await page.$eval('.foxwarm-context-scrollbar-segment', element => element.getBoundingClientRect().height)
  const persisted = await page.evaluate(() => window.localStorage.getItem('foxwarm.contextScrollbar.verticalScale'))
  assert.equal(persisted, 'rendered-height')
  assert.notEqual(after, before, 'rendered-height replaces token slice geometry')
  await page.$eval('.foxwarm-context-scrollbar-shell', element => element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 })))
  await page.waitForSelector('[role="menu"] [role="menuitemcheckbox"]')
  await page.click('[role="menu"] button:nth-of-type(4)')
  assert.equal(await page.$eval('.foxwarm-chat-messages', element => element.dataset.showSystemScrollbar), 'true')
  assert.notEqual(await page.$eval('.foxwarm-chat-messages', element => getComputedStyle(element).scrollbarWidth), 'none')
  await page.$eval('.foxwarm-context-scrollbar-shell', element => element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 })))
  await page.waitForSelector('[role="menu"] [role="menuitemcheckbox"]')
  const bothEnabledChecks = await page.$$eval('[role="menu"] [role="menuitemcheckbox"]', buttons => buttons.map(button => ({ checked: button.getAttribute('aria-checked'), hasCheck: !!button.querySelector('svg'), disabled: button.disabled })))
  assert.deepEqual(bothEnabledChecks, [{ checked: 'true', hasCheck: true, disabled: false }, { checked: 'true', hasCheck: true, disabled: false }])
  await page.click('[role="menu"] button:nth-of-type(5)')
  assert.equal(await page.$('.foxwarm-context-scrollbar-shell'), null, 'either enabled option may be turned off only after the other is enabled')
  assert.equal(await page.$eval('.foxwarm-chat-messages', element => element.dataset.showSystemScrollbar), 'true')
  await page.evaluate(() => window.localStorage.removeItem('foxwarm.contextScrollbar.verticalScale'))
  await page.evaluate(() => {
    localStorage.removeItem('foxwarm.contextScrollbar.showScrollbar')
    localStorage.removeItem('foxwarm.contextScrollbar.showMinimap')
    window.dispatchEvent(new Event('foxwarm-context-scrollbar-settings'))
  })
})

test('model-content bars and legend swatch use the assistant card surface in every theme', async () => {
  await mount(1000, 1000, 720, false, true)
  for (const theme of ['light', 'dark', '550a']) {
    const colors = await page.evaluate((theme) => {
      window.setFixtureTheme(theme)
      const card = document.querySelector('.foxwarm-assistant-message-card')
      const segment = document.querySelector('.foxwarm-context-scrollbar-segment-model-content')
      const swatch = document.querySelector('.foxwarm-context-scrollbar-legend-swatch.foxwarm-context-scrollbar-category-model')
      const reasoning = document.querySelector('.foxwarm-context-scrollbar-segment.foxwarm-context-scrollbar-tone-reasoning')
      return {
        card: getComputedStyle(card).backgroundColor,
        segment: getComputedStyle(segment).backgroundColor,
        swatch: getComputedStyle(swatch).backgroundColor,
        swatchOutline: getComputedStyle(swatch).boxShadow,
        reasoning: getComputedStyle(reasoning).backgroundColor,
      }
    }, theme)
    assert.equal(colors.segment, colors.card, `${theme} model-content bar matches assistant card surface`)
    assert.equal(colors.swatch, colors.card, `${theme} model-content swatch matches assistant card surface`)
    assert.notEqual(colors.swatchOutline, 'none', `${theme} white/panel swatch retains an outline`)
    assert.notEqual(colors.reasoning, colors.segment, `${theme} reasoning remains distinct from model content`)
  }
})

test('tool error bars retain their final error tone instead of the legend tool color', async () => {
  await mount(1000, 1000, 720, false, true)
  const colors = await page.evaluate(() => ({
    errorBar: getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-tone-tool-error')).backgroundColor,
    completedBar: getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-tone-tool-success')).backgroundColor,
    legendTool: getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-legend-swatch.foxwarm-context-scrollbar-category-tools')).backgroundColor,
  }))
  assert.equal(colors.completedBar, colors.legendTool)
  assert.notEqual(colors.errorBar, colors.legendTool)
})

test('per-pane composer clearance and gutter controls stay above the composer', async () => {
  await mount(900, 1000, 720, true)
  await page.addStyleTag({ content: '.foxwarm-chat-root form{display:block !important}' })
  await page.hover('.foxwarm-context-scrollbar-info-button')
  const constrained = await page.evaluate(() => {
    const root = document.querySelector('.foxwarm-chat-root').getBoundingClientRect()
    const composer = document.querySelector('.foxwarm-chat-composer-inner').getBoundingClientRect()
    const icon = document.querySelector('.foxwarm-context-scrollbar-info-button').getBoundingClientRect()
    const tooltip = document.querySelector('.foxwarm-context-scrollbar-tooltip')
    const tooltipRect = tooltip.getBoundingClientRect()
    const composerLayer = document.querySelector('.foxwarm-chat-composer-inner').parentElement
    tooltip.style.pointerEvents = 'auto'
    const topElement = document.elementFromPoint(tooltipRect.left + tooltipRect.width / 2, tooltipRect.top + tooltipRect.height / 2)
    tooltip.style.pointerEvents = ''
    return {
      rightGap: root.right - composer.right,
      iconCenter: icon.left + icon.width / 2,
      trackCenter: document.querySelector('.foxwarm-context-scrollbar').getBoundingClientRect().left + document.querySelector('.foxwarm-context-scrollbar').getBoundingClientRect().width / 2,
      belowTrack: icon.top - document.querySelector('.foxwarm-context-scrollbar').getBoundingClientRect().bottom,
      shellBottomGap: document.querySelector('.foxwarm-context-scrollbar-shell').getBoundingClientRect().bottom - icon.bottom,
      shellZ: Number(getComputedStyle(document.querySelector('.foxwarm-context-scrollbar-shell')).zIndex),
      composerZ: Number(getComputedStyle(composerLayer).zIndex),
      tooltipTopmost: !!topElement?.closest('.foxwarm-context-scrollbar-tooltip'),
    }
  })
  assert.ok(Math.abs(constrained.rightGap - 36) < 0.1, 'constrained pane reserves the shared outer gutter and minimap width')
  assert.ok(Math.abs(constrained.iconCenter - constrained.trackCenter) < 0.1, 'usage label is centered under the track')
  assert.ok(constrained.belowTrack >= 0 && Math.abs(constrained.shellBottomGap - 3) < 0.1, 'usage label sits below the track, 3px above the shell end')
  assert.ok(constrained.shellZ > constrained.composerZ, 'context shell and tooltip layer above the z-20 composer')
  assert.equal(constrained.tooltipTopmost, true, 'tooltip is not covered by the composer')

  await mount(1400, 1000, 720, true)
  await page.addStyleTag({ content: '.foxwarm-chat-root form{display:block !important}' })
  const wide = await page.evaluate(() => {
    const root = document.querySelector('.foxwarm-chat-root').getBoundingClientRect()
    const composer = document.querySelector('.foxwarm-chat-composer-inner').getBoundingClientRect()
    return { leftGap: composer.left - root.left, rightGap: root.right - composer.right }
  })
  assert.ok(Math.abs(wide.rightGap - wide.leftGap - 20) < 0.1, 'wide pane centers the column after reserving the minimap')
})

test('mobile leaves the native chat layout and hides the custom gutter', async () => {
  await mount(390, 1000, 720, true)
  assert.equal(await page.$('.foxwarm-context-scrollbar-shell'), null)
  assert.equal(await page.$eval('.foxwarm-chat-message-region', element => getComputedStyle(element).display), 'block')
})


for (const preferences of [{ showScrollbar: false, showMinimap: true }, { showScrollbar: true, showMinimap: false }]) {
  test(`Conversation overrides native=${preferences.showScrollbar}/minimap=${preferences.showMinimap} without changing preferences or column alignment`, async () => {
    await mount(1440, 1000, 900)
    await page.addStyleTag({ content: '.foxwarm-chat-root form{display:block !important}' })
    await page.evaluate(preferences => {
      localStorage.setItem('foxwarm.contextScrollbar.showScrollbar', String(preferences.showScrollbar))
      localStorage.setItem('foxwarm.contextScrollbar.showMinimap', String(preferences.showMinimap))
      window.dispatchEvent(new Event('foxwarm-context-scrollbar-settings'))
    }, preferences)
    await page.click('[aria-label="Open session options"]')
    // Exercise both independent history sources and both shared column widths.
    const fullWidth = preferences.showScrollbar
    for (const timelineView of ['conversation', 'detailed', 'grouped', 'conversation']) {
      const conversation = timelineView === 'conversation'
      const historyMode = conversation === preferences.showScrollbar ? 'continuous' : 'active'
      // Conversation's continuous history shows the turn scrollbar in the reserved column instead.
      const rail = conversation && historyMode === 'continuous'
      const native = conversation ? !rail : preferences.showScrollbar
      const minimap = !conversation && preferences.showMinimap
      const reserved = minimap || rail
      await page.evaluate(({ timelineView, historyMode, fullWidth }) => window.renderScrollbarChat(timelineView, historyMode, fullWidth), { timelineView, historyMode, fullWidth })
      await page.waitForFunction(({ native, reserved, fullWidth, timelineView }) => {
        const container = document.querySelector('.foxwarm-chat-messages')
        const content = document.querySelector('.foxwarm-chat-messages-content').getBoundingClientRect()
        const composer = document.querySelector('.foxwarm-chat-composer-inner').getBoundingClientRect()
        const gutter = container.offsetWidth - container.clientWidth
        return document.querySelector('[role="radiogroup"][aria-label="Timeline view"] [aria-checked="true"]')?.textContent.trim().toLowerCase() === timelineView
          && !!container.querySelector('[data-chat-message-anchor-key]')
          && container.dataset.showSystemScrollbar === String(native) && container.dataset.showContextMinimap === String(reserved)
          && (fullWidth ? Math.abs(content.left + content.right - composer.left - composer.right) < 2
            : Math.abs(content.left - composer.left) < 1 && Math.abs(content.right - composer.right) < 1)
          && Number.parseFloat(getComputedStyle(document.querySelector('.foxwarm-chat-composer')).paddingRight) === (reserved ? 36 : 16) + gutter
      }, {}, { native, reserved, fullWidth, timelineView })
      const state = await page.evaluate(() => {
        const container = document.querySelector('.foxwarm-chat-messages')
        const toggle = [...document.querySelectorAll('[data-session-ui-settings-menu] button')].find(button => button.textContent.includes('Show minimap') || button.textContent.includes('Show turn scrollbar'))
        const content = document.querySelector('.foxwarm-chat-messages-content').getBoundingClientRect()
        return {
          nativeWidth: getComputedStyle(container).scrollbarWidth,
          webkitDisplay: getComputedStyle(container, '::-webkit-scrollbar').display,
          padding: Number.parseFloat(getComputedStyle(container).paddingRight),
          overlay: !!document.querySelector('.foxwarm-context-scrollbar-overlay'),
          track: !!document.querySelector('.foxwarm-context-scrollbar-shell'),
          rail: !!document.querySelector('.foxwarm-turn-rail-shell'),
          toggle: { label: toggle.querySelector('span')?.textContent, checked: toggle.getAttribute('aria-checked'), disabled: toggle.disabled },
          preferences: [localStorage.getItem('foxwarm.contextScrollbar.showScrollbar'), localStorage.getItem('foxwarm.contextScrollbar.showMinimap')],
          width: content.width,
          scrollable: container.scrollHeight > container.clientHeight,
        }
      })
      assert.equal(state.scrollable, true, 'the real committed timeline overflows and exercises the native gutter')
      assert.equal(state.nativeWidth === 'none', !native)
      assert.equal(state.webkitDisplay === 'none', !native)
      assert.equal(state.padding, reserved ? 36 : 16, 'no unused minimap reservation')
      assert.equal(state.overlay, reserved, 'disabled minimap is unmounted, not a hidden layout owner')
      assert.equal(state.track, minimap)
      assert.equal(state.rail, rail)
      assert.deepEqual(state.toggle, conversation
        ? { label: 'Show turn scrollbar', checked: 'true', disabled: false }
        : { label: 'Show minimap', checked: String(minimap), disabled: preferences.showMinimap && !preferences.showScrollbar })
      assert.deepEqual(state.preferences, [String(preferences.showScrollbar), String(preferences.showMinimap)])
      if (!fullWidth) assert.ok(Math.abs(state.width - 1100) < 1, 'constrained reading width remains shared')
      else assert.ok(state.width > 1100, 'Full width removes only the Timeline cap, keeping the Composer centered')
    }
  })
}


test('memory size appears in the context overview and highlights the configured limit', async () => {
  await page.goto(fixtureUrl, { waitUntil: 'load' })
  await page.evaluate(() => { localStorage.setItem('foxwarm.contextScrollbar.showMinimap', 'true') })
  await mount(1000, 30000, 720, false, true, false, true)
  await page.hover('.foxwarm-context-scrollbar-info-button')
  const warning = await page.$eval('.foxwarm-memory-size', el => ({ text: el.textContent, warning: el.dataset.memoryWarning, color: getComputedStyle(el).color }))
  assert.match(warning.text, /21.1 KB/)
  assert.match(warning.text, /7,128 tokens/)
  assert.match(warning.text, /15% memory limit/)
  assert.equal(warning.warning, 'true')
  const label = await page.$eval('.foxwarm-context-scrollbar-info-button', el => ({ text: el.textContent, warning: el.dataset.memoryWarning, color: getComputedStyle(el).color }))
  assert.match(label.text, /^\d+%$/)
  assert.equal(label.warning, 'true', 'the usage label takes the warning colour over the memory limit')
  if (process.env.FOXWARM_MEMORY_SCREENSHOT_DIR) {
    await page.screenshot({ path: process.env.FOXWARM_MEMORY_SCREENSHOT_DIR + '/memory-warning.png' })
  }
  await mount(1000, 200000, 720, false, true, false, true)
  await page.hover('.foxwarm-context-scrollbar-info-button')
  const normal = await page.$eval('.foxwarm-memory-size', el => ({ text: el.textContent, warning: el.dataset.memoryWarning, color: getComputedStyle(el).color }))
  assert.equal(normal.warning, 'false')
  assert.doesNotMatch(normal.text, /Above/)
  assert.notEqual(normal.color, warning.color)
  assert.notEqual(await page.$eval('.foxwarm-context-scrollbar-info-button', el => getComputedStyle(el).color), label.color)
  if (process.env.FOXWARM_MEMORY_SCREENSHOT_DIR) {
    await page.screenshot({ path: process.env.FOXWARM_MEMORY_SCREENSHOT_DIR + '/memory-normal.png' })
  }
})
