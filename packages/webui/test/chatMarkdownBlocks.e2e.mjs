import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'
import sharp from 'sharp'
import { screenshotDir } from './screenshots.mjs'

// Real Chat over a scripted history: a Markdown reply's code block gets a language label, a Copy
// button and highlighting; task items show boxes; an image from this server's blobs shows and any
// other image is a link; a failed tool chip carries a mark besides its color; a queued message
// looks unsent; and a new Session shows a short starting hint. All data is fictional.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
let browser, page, server, fixtureUrl

const REPLY = [
  'CODE-REPLY: here is the script.',
  '',
  '```python',
  'def total(items):',
  '    return sum(item.price for item in items)  # keyword and comment',
  '```',
  '',
  '- [x] Draft the release notes',
  '- [ ] Review the changelog',
  '',
  '![Weekly chart](/api/blobs/chart.png) and ![Partner logo](https://example.invalid/logo.png)',
].join('\n')

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the Markdown blocks browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const chart = await sharp({ create: { width: 160, height: 80, channels: 3, background: '#2563eb' } }).png().toBuffer()
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { setLocalePreference } from './src/i18n'
    const params = new URLSearchParams(location.search)
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: params.get('mode') || 'light' })
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copiedText = text } } })
    let seq = 0
    const at = () => 1765000000000 + seq * 7000
    const row = (role, parts, meta = {}) => { seq++; return { role, parts, __meta: { seq, timestamp: at(), ...meta } } }
    const messages = params.has('empty') ? [] : [
      row('user', [{ text: 'Write the total function and the checklist.' }]),
      row('model', [{ functionCall: { id: 'call-1', name: 'exec', args: { command: 'npm test' } } }, { functionCall: { id: 'call-2', name: 'exec', args: { command: 'npm run lint' } } }]),
      row('tool', [
        { functionResponse: { tool_use_id: 'call-1', name: 'exec', response: { output: 'ok' } } },
        { functionResponse: { tool_use_id: 'call-2', name: 'exec', response: { error: 'lint failed' } } },
      ]),
      row('model', [{ text: ${JSON.stringify(REPLY)} }]),
    ]
    const queuedMessages = params.has('queued') ? [{ role: 'user', parts: [{ text: 'QUEUED: and the tests too' }], __meta: { queuedPreview: true, queueType: 'user', clientMessageId: 'client-1' } }] : []
    const session = { id: 'fixture/blocks', busy: false, runtimeState: { state: 'idle', busy: false, queueLength: queuedMessages.length }, queueLength: queuedMessages.length, messageCount: messages.length, historyVersion: 1 }
    window.fetch = async input => {
      const url = String(input)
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
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/blocks': 'fixture/blocks' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    setLocalePreference(params.get('lang') || 'en').then(() => createRoot(document.getElementById('root')).render(<Chat historyMode="active" sessionId="fixture/blocks" canonicalSessionId="fixture/blocks" sessionDisplayName="Blocks" timelineView={params.get('view') || 'grouped'} />))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-markdown-blocks-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' }, { highlighter: true })
  server = createServer((request, response) => {
    if (request.url.startsWith('/api/blobs/')) {
      response.writeHead(200, { 'Content-Type': 'image/png' })
      response.end(chart)
      return
    }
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

async function open(query, { width = 1100, height = 900, lang = 'en' } = {}) {
  await page.setViewport({ width, height })
  await page.goto(`${fixtureUrl}/?lang=${lang}&${query}`, { waitUntil: 'load' })
}
const shot = name => shots ? page.screenshot({ path: join(shots, `${name}.png`) }) : null

for (const lang of ['en', 'zh-CN']) test(`a reply's code block, task list and images (${lang})`, async () => {
  await open('', { lang })
  await page.waitForSelector('.foxwarm-code-block code[data-highlighted="true"]')
  const block = await page.$eval('.foxwarm-code-block', element => ({
    language: element.querySelector('.foxwarm-code-block-language').textContent,
    copy: element.querySelector('[data-markdown-code-copy]').textContent,
    copyLabel: element.querySelector('[data-markdown-code-copy]').getAttribute('aria-label'),
    keyword: element.querySelector('.fw-syntax-keyword')?.textContent,
    comment: element.querySelector('.fw-syntax-comment')?.textContent,
    keywordColor: getComputedStyle(element.querySelector('.fw-syntax-keyword')).color,
    textColor: getComputedStyle(element.querySelector('code')).color,
  }))
  assert.equal(block.language, 'python')
  assert.equal(block.copy, lang === 'en' ? 'Copy' : '复制')
  assert.equal(block.copyLabel, lang === 'en' ? 'Copy code' : '复制代码')
  assert.equal(block.keyword, 'def')
  assert.equal(block.comment, '# keyword and comment')
  assert.notEqual(block.keywordColor, block.textColor)

  const tasks = await page.$$eval('.foxwarm-markdown li.foxwarm-task-item', items => items.map(item => [item.querySelector('[role="img"]').getAttribute('aria-label'), item.textContent.trim()]))
  assert.deepEqual(tasks, lang === 'en'
    ? [['Done', 'Draft the release notes'], ['Not done', 'Review the changelog']]
    : [['已完成', 'Draft the release notes'], ['未完成', 'Review the changelog']])
  assert.equal(await page.$('.foxwarm-markdown input'), null)

  await page.waitForFunction(() => document.querySelector('img.foxwarm-markdown-image')?.complete)
  const images = await page.evaluate(() => ({
    shown: [...document.querySelectorAll('.foxwarm-markdown img')].map(image => [new URL(image.src).pathname, image.alt, image.naturalWidth]),
    links: [...document.querySelectorAll('.foxwarm-markdown a.foxwarm-markdown-image-link')].map(link => [link.href, link.textContent]),
  }))
  assert.deepEqual(images.shown, [['/api/blobs/chart.png', 'Weekly chart', 160]])
  assert.deepEqual(images.links, [['https://example.invalid/logo.png', lang === 'en' ? 'Image: Partner logo' : '图片：Partner logo']])
  await shot(`markdown-blocks-${lang}`)

  await page.click('[data-markdown-code-copy]')
  await page.waitForFunction(() => document.querySelector('[data-markdown-code-copy]').dataset.copied === 'true')
  assert.equal(await page.evaluate(() => window.copiedText), 'def total(items):\n    return sum(item.price for item in items)  # keyword and comment')
})

test('a failed tool chip carries a mark and a label, not only its color', async () => {
  await open('')
  await page.waitForSelector('[data-tool-tag-tone="error"]')
  const chips = await page.$$eval('[data-tool-call-tag]', tags => tags.map(tag => [tag.dataset.toolTagTone, tag.getAttribute('aria-label'), tag.querySelector('svg').getAttribute('class')]))
  const failed = chips.find(([tone]) => tone === 'error')
  assert.equal(failed[1], 'exec ×1, failed')
  assert.match(failed[2], /circle-x/)
  assert.ok(chips.some(([tone, label]) => tone !== 'error' && label === null))
})

test('a queued message is outlined, unlike a sent one', async () => {
  await open('queued')
  await page.waitForSelector('.foxwarm-user-message-bubble[data-queued]')
  const [sent, queued] = await page.$$eval('.foxwarm-user-message-bubble', bubbles => bubbles.map(bubble => getComputedStyle(bubble).backgroundColor))
  assert.notEqual(sent, queued)
  await shot('queued-message')
})

for (const [lang, width] of [['en', 1100], ['zh-CN', 1100], ['en', 390], ['zh-CN', 390]]) test(`a new Session shows a starting hint (${lang}, ${width}px)`, async () => {
  await open('empty', { lang, width, height: width < 500 ? 844 : 900 })
  const hint = await page.waitForSelector('[data-chat-empty]')
  const text = await hint.evaluate(element => element.textContent)
  const desktop = width >= 500
  assert.equal(text, lang === 'en'
    ? desktop ? 'Describe a task to get started. You can also drop files or paste images here.' : 'Describe a task to get started.'
    : desktop ? '说说要做什么。也可以把文件拖到这里，或直接粘贴图片。' : '说说要做什么。')
  // A little above the middle of the space over the composer.
  const place = await page.evaluate(() => {
    const hint = document.querySelector('[data-chat-empty]').firstChild
    const range = document.createRange(); range.selectNodeContents(hint.parentElement)
    const text = range.getBoundingClientRect()
    const region = document.querySelector('.foxwarm-chat-message-region').getBoundingClientRect()
    const composer = document.querySelector('.foxwarm-chat-composer-inner').getBoundingClientRect()
    return (text.top + text.height / 2 - region.top) / (composer.top - region.top)
  })
  assert.ok(place > 0.3 && place < 0.5, String(place))
  await shot(`empty-session-${lang}-${width}`)
})

test('on a phone the composer controls take taps from 44px around them', async () => {
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.goto(`${fixtureUrl}/?lang=en&empty`, { waitUntil: 'load' })
  await page.waitForSelector('[aria-label="Attach files"]')
  // Some text, so Send and its options are enabled as when sending.
  await page.click('.foxwarm-chat-composer .cm-content')
  await page.keyboard.type('Pack an umbrella')
  const hits = await page.evaluate(() => [...document.querySelectorAll('.foxwarm-chat-composer .foxwarm-touch-target')].map(control => {
    const box = control.getBoundingClientRect()
    const x = box.left + box.width / 2, y = box.top + box.height / 2
    const owner = (px, py) => document.elementFromPoint(px, py)?.closest('.foxwarm-touch-target')
    const name = element => element ? element.getAttribute('aria-label') || element.className.split(' ')[0] : 'nothing'
    // 21px out on every side of the center, and every corner of the control itself.
    const points = [[x - 21, y], [x + 21, y], [x, y - 21], [x, y + 21],
      [box.left + 1, box.top + 1], [box.right - 1, box.top + 1], [box.left + 1, box.bottom - 1], [box.right - 1, box.bottom - 1]]
    return { name: name(control), misses: points.filter(([px, py]) => owner(px, py) !== control).map(([px, py]) => `${Math.round(px - x)},${Math.round(py - y)} → ${name(owner(px, py))}`) }
  }))
  await shot('composer-phone')
  for (const control of ['Attach files', 'Send options', 'Send message']) assert.ok(hits.some(hit => hit.name === control), `${control} is tested: ${JSON.stringify(hits)}`)
  for (const { name, misses } of hits) assert.deepEqual(misses, [], `${name} doesn't own its whole tap area`)
})

test('a file dropped on the conversation attaches to the draft', async () => {
  await open('')
  await page.waitForSelector('.foxwarm-chat-messages [data-search-row]')
  const result = await page.evaluate(async () => {
    const files = new DataTransfer()
    files.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' }))
    const target = document.querySelector('.foxwarm-chat-messages [data-search-row]')
    const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: files })
    target.dispatchEvent(over)
    await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)))
    const hint = !!document.querySelector('.foxwarm-chat-composer')?.textContent.includes('Drop files')
    const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: files })
    target.dispatchEvent(drop)
    await new Promise(resolve => setTimeout(resolve, 300))
    return { overHandled: over.defaultPrevented, hint, dropHandled: drop.defaultPrevented, attached: !!document.querySelector('[data-composer-attachment-ref]') }
  })
  assert.deepEqual(result, { overHandled: true, hint: true, dropHandled: true, attached: true })
})
