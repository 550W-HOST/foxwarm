import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import sharp from 'sharp'
import { build } from './browserFixtureBundle.mjs'
import { clipWebm, serveRange, toneWav } from './mediaFixtures.mjs'
import puppeteer from 'puppeteer-core'
import { screenshotDir } from './screenshots.mjs'

// Real Chat with reply file links, an expanded file-tool path and sent files, over a fetch stub
// that answers Code's stat/read routes and the path download route. Covers the file-link menu,
// the shared file viewer for each file kind, and the System › Agents and Debug info entry points.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes light and dark screenshots there.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
let browser, page, server, fixtureUrl
// Media requests the fixture server answered: path, Range header and status.
const mediaRequests = []

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the file viewer browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const png = await sharp({ create: { width: 40, height: 24, channels: 3, background: '#16a34a' } }).png().toBuffer()
  const image = png.toString('base64')
  // A 4-second VP8 WebM (ffmpeg testsrc2, keyframe every second) and a 3-second WAV tone.
  const clip = await clipWebm()
  const tone = toneWav(3)
  const brokenVideo = Buffer.from('not a video, only a name that says so\n')
  // Path → [bytes, type]: the Main server's files on /download and the read route of both Nodes.
  const media = {
    'master:/work/demo/clip.webm': [clip, 'video/webm'],
    'master:/work/demo/long.webm': [clip, 'video/webm'],
    'master:/work/demo/tone.wav': [tone, 'audio/wav'],
    'master:/work/demo/broken.mp4': [brokenVideo, 'video/mp4'],
    'master:/srv/out/clip.webm': [clip, 'video/webm'],
    'master:/srv/out/tone.wav': [tone, 'audio/wav'],
    'remote:/srv/remote/clip.webm': [clip, 'video/webm'],
  }
  const mediaSizes = { ...Object.fromEntries(Object.entries(media).map(([key, [bytes]]) => [key, bytes.length])), 'master:/work/demo/long.webm': 60 * 1024 * 1024, 'remote:/srv/remote/huge.mp4': 60 * 1024 * 1024 }
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import { PromptLayers } from './src/components/SystemAgentLayers'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { initializeLocale } from './src/i18n'
    import { setPendingOwner } from './src/pendingStore'
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: new URLSearchParams(location.search).get('mode') === 'dark' ? 'dark' : 'light' })
    const image = Uint8Array.from(atob(${JSON.stringify(image)}), c => c.charCodeAt(0))
    const notes = Array.from({ length: 40 }, (_, index) => 'line ' + (index + 1) + ' of the notes file').join('\\n')
    const big = Array.from({ length: 30000 }, (_, index) => 'log line ' + index + ' ' + 'x'.repeat(40)).join('\\n')
    const files = {
      '/work/demo/notes.txt': notes,
      '/data/agents/fixture/memory/USER.md': '# About the user\\n\\n- Prefers fish.\\n',
      '/work/demo/README.md': '# Read me\\n\\nSome **bold** text and a list:\\n\\n- one\\n- two\\n',
      '/work/demo/data.json': '{"name":"demo","id":9007199254740993,"n":1e400,"items":[1,2,3],"nested":{"ok":true}}',
      '/work/demo/paper.pdf': '%PDF-1.4\\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\\ntrailer << /Root 1 0 R >>\\n%%EOF\\n',
      '/work/demo/scan.dat': '%PDF-1.4\\n1 0 obj << >> endobj\\n%%EOF\\n',
      // Text that mentions a signature, and a text file under a binary-sounding name.
      '/work/demo/header-guide.json': '{"format":"PDF","prefix":"%PDF-"}',
      '/work/demo/libm.so': '/* GNU ld script */\\nOUTPUT_FORMAT(elf64-x86-64)\\nGROUP ( /lib/x86_64-linux-gnu/libm.so.6 AS_NEEDED ( /lib/x86_64-linux-gnu/libmvec.so.1 ) )\\n',
      // Nesting whose indented form would be many times its size.
      '/work/demo/deep.json': '['.repeat(3000) + ']'.repeat(3000),
      '/work/demo/chart.png': image,
      '/work/demo/archive.zip': new Uint8Array([80, 75, 3, 4, 0, 0, 0, 0, 1, 2]),
      '/work/demo/big.log': big,
      '/srv/out/report.md': '# Weekly report\\n\\nAll green.',
      // A Markdown file whose links resolve against its own directory.
      '/work/demo/docs/guide.md': ['# Guide', '', 'See [the other page](./other.md#setup), [the notes](../notes.txt#L2), [the sources](../src), [an absolute path](/work/demo/README.md), [the site](https://example.com/) and [the details](#more-details).', '', ...Array.from({ length: 80 }, (_, index) => 'Filler line ' + index + '.'), '', '## More details', '', 'The end.'].join('\\n'),
      '/work/demo/docs/other.md': '# Other page\\n\\nBack to [the guide](guide.md).',
      '/srv/out/bundle.bin': new Uint8Array([0, 1, 2, 3, 0, 0]),
    }
    const directories = new Set(['/work/demo/src'])
    // A file on another Node, over Code's 50 MiB read limit.
    const remote = { '/srv/remote/huge.iso': 60 * 1024 * 1024, '/srv/remote/growing.log': 50 * 1024 * 1024 }
    // Under the limit at stat, over it by the time it is read.
    const grown = new Set(['/srv/remote/growing.log'])
    // Video and audio: their stat sizes (the bytes come from the fixture server). The Main server's
    // long.webm is over the read limit, which its path download doesn't have.
    const mediaSizes = ${JSON.stringify(mediaSizes)}
    window.__fixture = { codeOpened: [], codeFolders: [], opened: [], copied: [], downloads: [], requests: [], holdSign: false, releaseSign: null }
    // Fixtures bundle the plain-text editor fallback; mainHostFileViewer.e2e.mjs covers the code editor.
    window.editorText = () => document.querySelector('[data-file-viewer] textarea')?.value ?? ''
    window.open = (url) => { window.__fixture.opened.push(String(url)); return null }
    window.confirm = (message) => { window.__fixture.confirmed = (window.__fixture.confirmed || []).concat(String(message)); return false }
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__fixture.copied.push(text) } } })
    HTMLAnchorElement.prototype.click = function () { window.__fixture.downloads.push({ href: this.href, download: this.download }) }
    let seq = 0
    const row = (role, parts) => ({ role, parts, __meta: { seq: ++seq, timestamp: 1700000000000 + seq * 1000 } })
    const delivery = (id, fileName, mimeType, path) => ({ version: 1, deliveryId: id, targetKind: 'session', targetId: 'fixture/files', fileName, mimeType, sizeBytes: mediaSizes['master:' + path] ?? (typeof files[path] === 'string' ? new TextEncoder().encode(files[path]) : files[path]).length, downloadPath: path, downloadNodeId: 'master', sourceNodeId: 'master' })
    const messages = [
      row('user', [{ text: 'Show me the files.' }]),
      row('model', [{ functionCall: { id: 'read-1', name: 'read', args: { filePath: 'notes.txt', startLine: 2, endLine: 3 } } }]),
      row('tool', [{ functionResponse: { tool_use_id: 'read-1', name: 'read', response: { content: 'line 2\\nline 3' }, __meta: { resolvedPaths: [{ raw: 'notes.txt', resolved: '/work/demo/notes.txt', nodeId: 'master' }], placementAfter: { node: 'master', cwd: '/work/demo' } } } }]),
      row('model', [{ text: 'Files:\\n\\n[notes](notes.txt#L2-L3), [readme](README.md), [data](data.json), [chart](chart.png), [archive](archive.zip), [big](big.log), [paper](paper.pdf), [scan](scan.dat), [guide](header-guide.json), [libm](libm.so), [deep](deep.json), [missing](missing.pdf), [the guide](docs/guide.md) and [the sources](src).' }]),
      row('model', [{ text: 'Media: [clip](/work/demo/clip.webm), [tone](/work/demo/tone.wav), [broken](/work/demo/broken.mp4) and [long](/work/demo/long.webm).' }]),
      row('model', [{ functionCall: { id: 'read-2', name: 'read', args: { filePath: '/srv/remote/huge.iso', node: 'remote' } } }]),
      row('tool', [{ functionResponse: { tool_use_id: 'read-2', name: 'read', response: { content: 'binary' }, __meta: { resolvedPaths: [{ raw: '/srv/remote/huge.iso', resolved: '/srv/remote/huge.iso', nodeId: 'remote' }], placementAfter: { node: 'remote', cwd: '/srv/remote' } } } }]),
      row('model', [{ text: 'The disk image is [huge.iso](/srv/remote/huge.iso) and the log [growing.log](/srv/remote/growing.log) on the other Node, with the clip [clip.webm](/srv/remote/clip.webm) and the recording [huge.mp4](/srv/remote/huge.mp4).' }]),
      row('model', [{ functionCall: { id: 'send-1', name: 'send_file', args: { filePath: '/srv/out/report.md' } } }, { functionCall: { id: 'send-2', name: 'send_file', args: { filePath: '/srv/out/bundle.bin' } } }]),
      row('tool', [
        { functionResponse: { tool_use_id: 'send-1', name: 'send_file', response: { fileDelivery: delivery('d-report', 'report.md', 'text/markdown', '/srv/out/report.md') } } },
        { functionResponse: { tool_use_id: 'send-2', name: 'send_file', response: { fileDelivery: delivery('d-bundle', 'bundle.bin', 'application/octet-stream', '/srv/out/bundle.bin') } } },
      ]),
      row('model', [{ functionCall: { id: 'send-3', name: 'send_file', args: { filePath: '/srv/out/clip.webm' } } }, { functionCall: { id: 'send-4', name: 'send_file', args: { filePath: '/srv/out/tone.wav' } } }]),
      row('tool', [
        { functionResponse: { tool_use_id: 'send-3', name: 'send_file', response: { fileDelivery: delivery('d-clip', 'clip.webm', 'video/webm', '/srv/out/clip.webm') } } },
        // An unknown type: the extension decides.
        { functionResponse: { tool_use_id: 'send-4', name: 'send_file', response: { fileDelivery: delivery('d-tone', 'tone.wav', 'application/octet-stream', '/srv/out/tone.wav') } } },
      ]),
      // Its first line ends in a link, under the corner a Detailed reply's toolbar used to cover.
      row('model', [{ text: 'The first line ends in [the notes on each of the files in the list above, with a label that is long enough to run to the end of the first line and then wrap on to the next one in a wide pane](notes.txt#L1)\\n\\nA second paragraph closes the reply.' }]),
      row('model', [{ text: 'Reference answer' }]),
    ]
    const session = { id: 'fixture/files', busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 }, queueLength: 0, messageCount: messages.length, historyVersion: 1 }
    const body = value => new Response(new Blob([value]), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href)
      window.__fixture.requests.push(url.pathname + url.search)
      const path = url.searchParams.get('path')
      if (url.pathname.endsWith('/vscode-web/fs/stat')) {
        if (directories.has(path)) return Response.json({ type: 2, size: 0 })
        if (url.searchParams.get('nodeId') === 'remote' && path in remote) return Response.json({ type: 1, size: remote[path] })
        const mediaSize = mediaSizes[url.searchParams.get('nodeId') + ':' + path]
        if (mediaSize !== undefined) return Response.json({ type: 1, size: mediaSize })
        if (path in files) return Response.json({ type: 1, size: (typeof files[path] === 'string' ? new TextEncoder().encode(files[path]) : files[path]).length })
        return Response.json({ error: 'missing' }, { status: 404 })
      }
      if (url.pathname.endsWith('/vscode-web/fs/read-file') && url.searchParams.get('nodeId') === 'remote' && grown.has(path)) return Response.json({ error: 'File is too large' }, { status: 413 })
      if (url.pathname.endsWith('/vscode-web/fs/read-file') || url.pathname.endsWith('/download')) return path in files ? body(files[path]) : Response.json({ error: 'missing' }, { status: 404 })
      if (url.pathname.endsWith('/download/sign')) {
        if (window.__fixture.holdSign) await new Promise(resolve => { window.__fixture.releaseSign = resolve })
        return Response.json({ url: '/download?signed=1&path=' + encodeURIComponent(JSON.parse(init.body).path) })
      }
      if (url.pathname.endsWith('/framework-prompt')) return Response.json({ text: '# Framework prompt\\n\\nYou are **helpful**.', modelDependent: false, model: 'local/wire', defaultModel: 'local/wire', operatorPrompt: { text: '# Service instructions', modelDependent: true } })
      if (url.pathname.endsWith('/agents/fixture/memory')) return Response.json({ memoryRoot: '/data/agents/fixture/memory', files: [{ path: 'USER.md', absolutePath: '/data/agents/fixture/memory/USER.md' }] })
      if (url.pathname.endsWith('/debug-file')) return Response.json({ resolvedPath: '/data/fixture.json', payload: { note: 'debug payload' } })
      return Response.json(url.pathname.includes('/history') ? { session, messages, queuedMessages: [], queueLength: 0, historyVersion: 1 }
        : url.pathname.includes('/models') ? { models: [] }
        : url.pathname.includes('/asr/status') ? { configured: false, available: false } : {})
    }
    class Socket {
      static CLOSED = 3
      constructor() { this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/files': 'fixture/files' } })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    const onOpenCodeFile = (label, lines, target) => window.__fixture.codeOpened.push({ label, lines, target })
    const agent = { id: 'fixture', inherit: null, inheritanceChain: ['fixture'], createdBy: null, creatorChain: ['fixture'], rules: [], ruleCount: 0, inheritable: false, restricted: false, isolationMigration: null, defaultNode: null, defaultCwd: null, memoryRoot: '/data/agents/fixture/memory' }
    // The language from the page's lang parameter (stored before the bundle runs).
    setPendingOwner({})
    initializeLocale().then(() => createRoot(document.getElementById('root')).render(<>
      <div style={{ height: '100%' }}><Chat historyMode="active" sessionId="fixture/files" canonicalSessionId="fixture/files" sessionDisplayName="Files" timelineView="detailed" onOpenCodeFile={onOpenCodeFile} /></div>
      <div id="agents" style={{ position: 'fixed', right: 0, bottom: 0, width: 360, padding: 8, background: 'white' }}><PromptLayers agent={agent} installation={{path:'/agents/00_SYSTEM.local.md', exists:true, hasOperatorPrompt:true}} onOpen={(workspace, path) => window.__fixture.codeFolders.push({ workspace, path })} onCreateInstallation={async () => {}} onShowAgent={() => {}} /></div>
    </>))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'chat-file-viewer-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent', loader: { '.ttf': 'dataurl' } })
  server = createServer((request, response) => {
    // Players load their media natively, with byte ranges.
    const requested = new URL(request.url, 'http://fixture')
    const node = requested.pathname === '/download' ? 'master' : requested.pathname === '/api/vscode-web/fs/read-file' ? requested.searchParams.get('nodeId') : null
    const entry = node && media[node + ':' + requested.searchParams.get('path')]
    if (entry) {
      // The undecodable file arrives late enough for the test to focus its player first.
      const delay = requested.searchParams.get('path').endsWith('/broken.mp4') ? 800 : 0
      setTimeout(() => {
        serveRange(request, response, ...entry)
        mediaRequests.push({ node, path: requested.searchParams.get('path'), url: request.url, range: request.headers.range ?? null, status: response.statusCode })
      }, delay)
      return
    }
    // The image viewer loads its image natively, not through the page's fetch stub.
    if (request.url.startsWith('/api/vscode-web/fs/read-file') && new URL(request.url, 'http://fixture').searchParams.get('path') === '/work/demo/chart.png') {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      return response.end(png)
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>localStorage.setItem('foxwarm_locale_v1', new URLSearchParams(location.search).get('lang') || 'en')</script><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
  if (shots) await mkdir(shots, { recursive: true })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

const fixture = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__fixture)))
const menuKeys = () => page.$$eval('[role="menu"] [data-context-menu-key]', items => items.map(item => ({ key: item.dataset.contextMenuKey, disabled: item.disabled })))
const replyLink = label => `[data-chat-timeline="committed"] a.foxwarm-code-link[data-code-label="${label}"]`
const shot = async name => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }) }

async function load(mode = 'light', lang = 'en') {
  await page.setViewport({ width: 1100, height: 900 })
  await page.goto(`${fixtureUrl}/?mode=${mode}&lang=${lang}`, { waitUntil: 'load' })
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('Reference answer'))
}

// A real mouse click on a point of the link that the link itself receives, once the link holds
// still. A shown reply toolbar sits over the top edge of its card and of the row above, so the
// centre of a link next to it, or of a link that wraps, may not be the link.
async function clickLink(selector) {
  await page.$eval(selector, async element => {
    element.scrollIntoView({ block: 'nearest' })
    // The timeline may still be moving it (a card's expand transition, the follow-bottom scroll
    // that answers it): wait until its box holds still for a few frames.
    const box = () => { const rect = element.getBoundingClientRect(); return `${rect.left},${rect.top},${rect.width},${rect.height}` }
    let last = box()
    let still = 0
    for (let frame = 0; frame < 120 && still < 4; frame++) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      const next = box()
      still = next === last ? still + 1 : 0
      last = next
    }
  })
  const point = await page.$eval(selector, element => {
    for (const rect of element.getClientRects()) {
      const y = rect.top + rect.height / 2
      for (let step = 1; step < 8; step++) {
        const x = rect.left + rect.width * step / 8
        const hit = document.elementFromPoint(x, y)
        if (hit && element.contains(hit)) return { x, y }
      }
    }
    return null
  })
  assert.ok(point, `no visible point on ${selector}`)
  await page.mouse.click(point.x, point.y)
}

async function openMenu(selector) {
  await clickLink(selector)
  await page.waitForSelector('[role="menu"] [data-context-menu-key="code"]')
  // File actions wait for the Node's answer.
  await page.waitForFunction(() => ![...document.querySelectorAll('[role="menu"] [data-context-menu-key]')].some(item => item.disabled))
}

async function closeViewer() {
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer]') && !document.querySelector('[data-image-preview]'))
}

async function viewFile(label) {
  await openMenu(replyLink(label))
  await page.click('[role="menu"] [data-context-menu-key="view"]')
}

test('a reply file link opens the menu; directories offer only Code and the path', async () => {
  await load()
  await openMenu(replyLink('notes.txt#L2-L3'))
  assert.deepEqual((await menuKeys()).map(item => item.key), ['view', 'code', 'download', 'copy', 'newTab'])
  await shot('menu-light')
  await page.click('[role="menu"] [data-context-menu-key="copy"]')
  await page.waitForFunction(() => window.__fixture.copied.length === 1)
  assert.deepEqual((await fixture()).copied, ['/work/demo/notes.txt'])
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))

  await openMenu(replyLink('notes.txt#L2-L3'))
  await page.click('[role="menu"] [data-context-menu-key="code"]')
  const opened = (await fixture()).codeOpened
  assert.deepEqual(opened, [{ label: 'notes.txt#L2-L3', lines: { startLine: 2, endLine: 3 }, target: { nodeId: 'master', resolvedPath: '/work/demo/notes.txt' } }])

  await openMenu(replyLink('notes.txt#L2-L3'))
  await page.click('[role="menu"] [data-context-menu-key="newTab"]')
  const tab = new URL((await fixture()).opened.at(-1), fixtureUrl)
  assert.equal(tab.pathname, '/api/vscode-web/fs/read-file')
  assert.equal(tab.searchParams.get('inline'), '1')
  assert.equal(tab.searchParams.get('path'), '/work/demo/notes.txt')

  await openMenu(replyLink('notes.txt#L2-L3'))
  await page.click('[role="menu"] [data-context-menu-key="download"]')
  await page.waitForFunction(() => window.__fixture.downloads.length === 1)
  const download = (await fixture()).downloads[0]
  assert.equal(download.download, 'notes.txt')
  assert.equal(new URL(download.href).searchParams.get('path'), '/work/demo/notes.txt')

  await openMenu(replyLink('src'))
  assert.deepEqual((await menuKeys()).map(item => item.key), ['code', 'copy'])
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
})

test("a Detailed reply's toolbar straddles the card's top edge and leaves the first line to the pointer", async () => {
  await load()
  const link = replyLink('notes.txt#L1')
  await page.$eval(link, element => element.scrollIntoView({ block: 'center' }))
  const geometry = () => page.$eval(link, element => {
    const card = element.closest('.foxwarm-assistant-message-card')
    const toolbar = card.querySelector(':scope > .foxwarm-assistant-action-buttons')
    const box = element => { const rect = element.getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } }
    const first = element.getClientRects()[0]
    return { card: box(card), toolbar: box(toolbar), opacity: getComputedStyle(toolbar).opacity, end: { x: first.right - 6, y: first.top + first.height / 2 } }
  })
  const hidden = await geometry()
  // The link's first line ends under the toolbar's column, the corner the toolbar used to cover.
  assert.ok(hidden.end.x > hidden.toolbar.left && hidden.end.x < hidden.toolbar.right, JSON.stringify(hidden))
  const hits = point => page.evaluate(({ x, y }, selector) => {
    const hit = document.elementFromPoint(x, y)
    return { link: !!hit && document.querySelector(selector).contains(hit), toolbar: !!hit?.closest('.foxwarm-assistant-action-buttons') }
  }, point, link)

  // Hovering the reply shows it; the end of the first line is still the link, and a real click
  // opens the file-link menu.
  await page.mouse.move(hidden.end.x, hidden.end.y)
  await page.waitForFunction(selector => getComputedStyle(document.querySelector(selector).closest('.foxwarm-assistant-message-card').querySelector(':scope > .foxwarm-assistant-action-buttons')).opacity === '1', {}, link)
  assert.deepEqual(await hits(hidden.end), { link: true, toolbar: false })
  await page.mouse.click(hidden.end.x, hidden.end.y)
  await page.waitForSelector('[role="menu"] [data-context-menu-key="code"]')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))

  // It is centred on the card's top border. Hidden, it takes no pointer: a point on it belongs to
  // what lies underneath.
  assert.ok(Math.abs((hidden.toolbar.top + hidden.toolbar.bottom) / 2 - hidden.card.top) <= 1, 'centred on the top border')
  const onToolbar = { x: (hidden.toolbar.left + hidden.toolbar.right) / 2, y: hidden.toolbar.top + 2 }
  // (Closing the menu put focus back on the link, which shows the toolbar like hover does.)
  await page.evaluate(() => document.activeElement?.blur())
  await page.mouse.move(0, 0)
  await sleep(250)
  assert.equal((await hits(onToolbar)).toolbar, false)

  // Moving onto the part outside the card keeps it shown, and it takes the pointer there.
  await page.mouse.move(hidden.end.x, hidden.end.y)
  await page.mouse.move(onToolbar.x, hidden.card.top - 2, { steps: 4 })
  await sleep(250)
  assert.equal((await geometry()).opacity, '1')
  assert.equal((await hits({ x: onToolbar.x, y: hidden.card.top - 2 })).toolbar, true)

  // The toolbar of the reply below, shown, doesn't reach the text of this reply.
  const below = await page.$eval(link, element => {
    const card = element.closest('.foxwarm-assistant-message-card')
    const next = [...document.querySelectorAll('[data-chat-timeline="committed"] .foxwarm-assistant-message-card')].find(other => other.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_PRECEDING)
    const last = card.querySelector('p:last-of-type').getClientRects()
    const line = last[last.length - 1]
    const rect = next.getBoundingClientRect()
    return { hover: { x: rect.left + 20, y: rect.top + rect.height / 2 }, text: { bottom: line.bottom, x: next.querySelector(':scope > .foxwarm-assistant-action-buttons').getBoundingClientRect().left + 4 } }
  })
  await page.mouse.move(below.hover.x, below.hover.y)
  await sleep(250)
  const lowerToolbar = await page.$eval(link, element => {
    const card = element.closest('.foxwarm-assistant-message-card')
    const next = [...document.querySelectorAll('[data-chat-timeline="committed"] .foxwarm-assistant-message-card')].find(other => other.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_PRECEDING)
    const toolbar = next.querySelector(':scope > .foxwarm-assistant-action-buttons')
    return { top: toolbar.getBoundingClientRect().top, opacity: getComputedStyle(toolbar).opacity }
  })
  assert.equal(lowerToolbar.opacity, '1')
  assert.ok(lowerToolbar.top >= below.text.bottom, JSON.stringify({ lowerToolbar, below }))
  await page.mouse.move(0, 0)
})

test('modifier clicks keep the native Code link; Enter opens the menu with focus on an item', async () => {
  await load()
  const href = await page.$eval(replyLink('README.md'), element => element.getAttribute('href'))
  assert.match(href, /vscode-web/)
  const prevented = await page.$eval(replyLink('README.md'), element => {
    // Record whether the app takes the click; the fixture itself stops the native new tab.
    let taken = false
    const record = event => { const cancel = event.preventDefault.bind(event); cancel(); event.preventDefault = () => { taken = true } }
    window.addEventListener('click', record, { capture: true, once: true })
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true, button: 0 }))
    return taken
  })
  assert.equal(prevented, false)
  assert.equal(await page.$('[role="menu"]'), null)
  await page.focus(replyLink('README.md'))
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.activeElement?.closest('[role="menu"]'))
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
})

test('View shows text with a wrap toggle, Markdown rendered and as source, pretty JSON, images and a download fallback', async () => {
  for (const mode of ['light', 'dark']) {
    await load(mode)
    await viewFile('notes.txt#L2-L3')
    await page.waitForFunction(() => editorText().includes('line 1 of the notes'))
    assert.match(await page.$eval('[data-file-viewer-subtitle]', element => element.textContent), /\/work\/demo\/notes\.txt/)
    assert.equal(await page.$eval('[data-file-viewer-wrap]', element => element.getAttribute('aria-pressed')), 'true')
    await page.click('[data-file-viewer-wrap]')
    assert.equal(await page.$eval('[data-file-viewer-wrap]', element => element.getAttribute('aria-pressed')), 'false')
    await shot(`viewer-text-${mode}`)
    await closeViewer()

    await viewFile('README.md')
    await page.waitForSelector('[data-file-viewer-kind="markdown"] [data-file-viewer-rendered] h1')
    assert.equal(await page.$eval('[data-file-viewer-rendered] h1', element => element.textContent), 'Read me')
    await shot(`viewer-markdown-${mode}`)
    await page.click('[data-file-viewer-markdown-mode] button[aria-pressed="false"]')
    await page.waitForFunction(() => editorText().startsWith('# Read me'))
    await closeViewer()

    await viewFile('data.json')
    await page.waitForFunction(() => document.querySelector('[data-file-viewer-kind="json"]') && editorText().includes('  "name": "demo"'))
    // Indented without a parse round trip: values JavaScript can't hold keep their spelling.
    assert.match(await page.evaluate(() => editorText()), /\n {2}"id": 9007199254740993,\n {2}"n": 1e400,\n/)
    await page.click('[data-file-viewer-copy]')
    await page.waitForFunction(() => window.__fixture.copied.some(text => text.includes('"id": 9007199254740993') && text.includes('"n": 1e400')))
    await closeViewer()

    await viewFile('chart.png')
    await page.waitForFunction(() => document.querySelector('[data-image-preview] img')?.naturalWidth === 40, { polling: 100 })
    await shot(`viewer-image-${mode}`)
    await closeViewer()

    await viewFile('archive.zip')
    await page.waitForSelector('[data-file-viewer-kind="unsupported"] [data-file-viewer-fallback] [data-file-viewer-download]')
    assert.ok(await page.$('[data-file-viewer-fallback] [data-file-viewer-new-tab]'))
    await shot(`viewer-unsupported-${mode}`)
    await page.click('[data-file-viewer-fallback] [data-file-viewer-download]')
    await page.waitForFunction(() => window.__fixture.downloads.some(item => item.download === 'archive.zip'))
    await closeViewer()
  }
})

test('large text shows its beginning with the download', async () => {
  await load()
  await viewFile('big.log')
  await page.waitForSelector('[data-file-viewer-kind="text"] [data-file-viewer-partial] button')
  await page.waitForFunction(() => editorText().startsWith('log line 0'))
  // The first mebibyte, not the whole file.
  assert.ok(await page.evaluate(() => editorText().length <= 1024 * 1024))
  await closeViewer()
})

test('expanded tool-card paths use the same menu and never toggle the card', async () => {
  await load()
  const card = '[data-chat-timeline="committed"] .foxwarm-tool-card'
  await page.click(`${card} .foxwarm-tool-header-toggle`)
  const link = `${card} .foxwarm-tool-expanded-content a.foxwarm-code-link, ${card} a.foxwarm-code-link`
  await page.waitForSelector(link)
  await openMenu(link)
  assert.deepEqual((await menuKeys()).map(item => item.key), ['view', 'code', 'download', 'copy', 'newTab'])
  await page.click('[role="menu"] [data-context-menu-key="code"]')
  const opened = (await fixture()).codeOpened.at(-1)
  assert.deepEqual(opened, { label: 'notes.txt', lines: { startLine: 2, endLine: 3 }, target: { nodeId: 'master', resolvedPath: '/work/demo/notes.txt' } })
  assert.ok(await page.$(`${card} .foxwarm-tool-expanded-content`), 'the card stays expanded')
  await openMenu(link)
  await page.click('[role="menu"] [data-context-menu-key="view"]')
  await page.waitForSelector('[data-file-viewer-kind="text"]')
  await closeViewer()
  assert.ok(await page.$(`${card} .foxwarm-tool-expanded-content`), 'the card stays expanded')
})

test('sent files open in the viewer and keep their download', async () => {
  await load()
  await page.click('[data-delivery-id="d-report"] .reply-file-main')
  await page.waitForSelector('[data-file-viewer-kind="markdown"] [data-file-viewer-rendered] h1')
  assert.equal(await page.$eval('[data-file-viewer-rendered] h1', element => element.textContent), 'Weekly report')
  await closeViewer()
  await page.click('[data-delivery-id="d-bundle"] .reply-file-main')
  await page.waitForSelector('[data-file-viewer-kind="unsupported"] [data-file-viewer-download]')
  await page.click('[data-file-viewer-fallback] [data-file-viewer-download]')
  await page.waitForFunction(() => window.__fixture.downloads.some(item => item.download === 'bundle.bin'))
  await closeViewer()
  await page.click('[data-delivery-id="d-report"] .reply-file-download')
  await page.waitForFunction(() => window.__fixture.downloads.some(item => item.download === 'report.md'))
})

// The player in the open viewer: its source, metadata and position.
const player = () => page.$eval('[data-file-viewer] [data-file-viewer-player]', element => ({ tag: element.tagName.toLowerCase(), src: element.getAttribute('src'), readyState: element.readyState, duration: element.duration, paused: element.paused, autoplay: element.autoplay, currentTime: element.currentTime, error: element.error?.code ?? null }))

// The player shows, loads its metadata without playing, and seeks.
async function checkPlayer(kind, duration) {
  await page.waitForSelector(`[data-file-viewer-kind="${kind}"] [data-file-viewer-player]`)
  await page.waitForFunction(() => document.querySelector('[data-file-viewer-player]')?.readyState >= 1, { polling: 100 })
  const loaded = await player()
  assert.equal(loaded.tag, kind)
  assert.ok(Math.abs(loaded.duration - duration) < 0.2, JSON.stringify(loaded))
  assert.equal(loaded.paused, true, 'no autoplay')
  assert.equal(loaded.autoplay, false)
  const seeked = await page.$eval('[data-file-viewer-player]', element => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no seeked event')), 10000)
    element.addEventListener('seeked', () => { clearTimeout(timer); resolve({ currentTime: element.currentTime, readyState: element.readyState }) }, { once: true })
    element.currentTime = 2.5
  }))
  assert.ok(Math.abs(seeked.currentTime - 2.5) < 0.05 && seeked.readyState >= 1, JSON.stringify(seeked))
  // The header keeps its Download.
  assert.ok(await page.$('[data-file-viewer] [data-file-viewer-download]'))
  return loaded
}

test('video and audio play in the viewer: metadata, seeking, the Main server path download and the remote read route', async () => {
  await load()
  mediaRequests.length = 0
  await viewFile('/work/demo/clip.webm')
  const video = await checkPlayer('video', 4)
  // A file on the Main server plays from its path download, served inline with byte ranges.
  const source = new URL(video.src, fixtureUrl)
  assert.equal(source.pathname, '/download')
  assert.equal(source.searchParams.get('path'), '/work/demo/clip.webm')
  assert.equal(source.searchParams.get('preview'), '1')
  assert.ok(mediaRequests.some(request => request.path === '/work/demo/clip.webm' && request.range && request.status === 206), JSON.stringify(mediaRequests))
  // The header keeps Open in new tab, Download and Close.
  assert.ok(await page.$('[data-file-viewer] [data-file-viewer-new-tab]'), 'Open in new tab')
  assert.ok(await page.$('[data-file-viewer] button[aria-label="Close"]'))
  // Fits the dialog with its aspect ratio: the element fills the body, its picture is contained.
  const fit = await page.$eval('[data-file-viewer-player]', element => {
    const box = element.getBoundingClientRect(), dialog = element.closest('[data-file-viewer]').getBoundingClientRect()
    return { inside: box.left >= dialog.left && box.right <= dialog.right && box.top >= dialog.top && box.bottom <= dialog.bottom + 1, fit: getComputedStyle(element).objectFit, width: element.videoWidth, height: element.videoHeight }
  })
  assert.deepEqual(fit, { inside: true, fit: 'contain', width: 320, height: 180 })

  // The player is in the dialog's Tab order, and its keys don't reach Chat.
  const focused = selector => page.evaluate(selector => !!document.activeElement?.matches(selector), selector)
  await page.focus('[data-file-viewer] button[aria-label="Close"]')
  await page.keyboard.press('Tab')
  assert.ok(await focused('[data-file-viewer-player]'), 'Tab from Close reaches the player')
  await page.keyboard.press('Tab')
  assert.ok(await focused('[data-file-viewer] [data-note-write]'), 'Tab from the player wraps to the first control')
  await page.keyboard.down('Shift'); await page.keyboard.press('Tab'); await page.keyboard.up('Shift')
  assert.ok(await focused('[data-file-viewer-player]'), 'Shift+Tab from the first control reaches the player')
  await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control')
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Search messages'), false)
  assert.ok(await focused('[data-file-viewer-player]'))
  // The player takes its own keys: Space plays and pauses.
  await page.keyboard.press('Space')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer-player]').paused, { polling: 50 })
  await page.keyboard.press('Space')
  await page.waitForFunction(() => document.querySelector('[data-file-viewer-player]').paused, { polling: 50 })
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer]'))
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.codeLabel), '/work/demo/clip.webm', 'focus back on the link')

  // Audio has the same player rules.
  await viewFile('/work/demo/tone.wav')
  const audio = await checkPlayer('audio', 3)
  assert.equal(new URL(audio.src, fixtureUrl).pathname, '/download')
  // The audio dialog takes its content's height, centred; the full width stays.
  const box = await page.$eval('[data-file-viewer]', element => { const rect = element.getBoundingClientRect(); return { height: rect.height, width: rect.width, middle: (rect.top + rect.bottom) / 2 } })
  assert.ok(box.height < 360 && box.width > 900 && Math.abs(box.middle - 450) < 2, JSON.stringify(box))
  await closeViewer()

  // A file on another Node plays from Code's read route, inline.
  mediaRequests.length = 0
  await viewFile('/srv/remote/clip.webm')
  const remote = await checkPlayer('video', 4)
  const remoteSource = new URL(remote.src, fixtureUrl)
  assert.equal(remoteSource.pathname, '/api/vscode-web/fs/read-file')
  assert.deepEqual([remoteSource.searchParams.get('nodeId'), remoteSource.searchParams.get('path'), remoteSource.searchParams.get('inline')], ['remote', '/srv/remote/clip.webm', '1'])
  assert.ok(mediaRequests.some(request => request.node === 'remote' && request.range && request.status === 206), JSON.stringify(mediaRequests))
  await closeViewer()
})

test("a video the browser can't decode falls back to the download; size limits stay as they were", async () => {
  await load()
  await viewFile('/work/demo/broken.mp4')
  // Focused when it fails: focus moves on to the fallback's Download, not to the page behind.
  await page.waitForSelector('[data-file-viewer-player]')
  await page.focus('[data-file-viewer-player]')
  await page.waitForSelector('[data-file-viewer-kind="unsupported"] [data-file-viewer-fallback] [data-file-viewer-download]')
  await page.waitForFunction(() => document.activeElement?.matches('[data-file-viewer-fallback] [data-file-viewer-download]'), { timeout: 2000 })
  await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control')
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Search messages'), false)
  assert.ok(await page.$('[data-file-viewer-fallback] [data-file-viewer-new-tab]'))
  assert.equal(await page.$('[data-file-viewer-player]'), null)
  await closeViewer()

  // Over the read limit on another Node: too large, without a request.
  mediaRequests.length = 0
  await clickLink(replyLink('/srv/remote/huge.mp4'))
  await page.waitForSelector('[role="menu"] [data-context-menu-reason]')
  await page.click('[role="menu"] [data-context-menu-key="view"]')
  await page.waitForSelector('[data-file-viewer-kind="error"] [data-file-viewer-fallback]')
  assert.equal(await page.$eval('[data-file-viewer-fallback] [role="alert"]', element => element.textContent), 'This file is too large to preview.')
  assert.equal(await page.$('[data-file-viewer-player]'), null)
  assert.ok(!(await fixture()).requests.some(request => request.includes('huge.mp4') && request.includes('read-file')))
  assert.ok(!mediaRequests.some(request => request.path.includes('huge.mp4')))
  await closeViewer()

  // The Main server's path download has no limit: a video over 50 MB still plays.
  await clickLink(replyLink('/work/demo/long.webm'))
  await page.waitForSelector('[role="menu"] [data-context-menu-reason]')
  await page.click('[role="menu"] [data-context-menu-key="view"]')
  const long = await checkPlayer('video', 4)
  assert.equal(new URL(long.src, fixtureUrl).pathname, '/download')
  await closeViewer()
})

test('sent video and audio tiles open the player', async () => {
  await load()
  const label = id => page.$eval(`[data-delivery-id="${id}"] .reply-file-main`, element => element.getAttribute('aria-label'))
  assert.equal(await label('d-clip'), 'View clip.webm')
  assert.equal(await label('d-tone'), 'View tone.wav')
  await page.$eval('[data-delivery-id="d-clip"] .reply-file-main', element => element.scrollIntoView({ block: 'center' }))
  await page.click('[data-delivery-id="d-clip"] .reply-file-main')
  const video = await checkPlayer('video', 4)
  assert.equal(new URL(video.src, fixtureUrl).searchParams.get('path'), '/srv/out/clip.webm')
  await page.click('[data-file-viewer] [data-file-viewer-download]')
  await page.waitForFunction(() => window.__fixture.downloads.some(item => item.download === 'clip.webm'))
  await closeViewer()
  await page.click('[data-delivery-id="d-tone"] .reply-file-main')
  await checkPlayer('audio', 3)
  await closeViewer()
})

test('video and audio viewer screenshots, zh-CN', async () => {
  if (!shots) return
  for (const mode of ['light', 'dark']) {
    await load(mode, 'zh-CN')
    await viewFile('/work/demo/clip.webm')
    await checkPlayer('video', 4)
    await page.$eval('[data-file-viewer-player]', element => element.focus())
    await shot(`zh-CN-viewer-video-${mode}`)
    await closeViewer()
    await viewFile('/work/demo/tone.wav')
    await checkPlayer('audio', 3)
    await shot(`zh-CN-viewer-audio-${mode}`)
    await closeViewer()
    await viewFile('/work/demo/broken.mp4')
    await page.waitForSelector('[data-file-viewer-kind="unsupported"] [data-file-viewer-fallback]')
    await shot(`zh-CN-viewer-video-fallback-${mode}`)
    await closeViewer()
  }
  await load('light', 'zh-CN')
  await page.$eval('[data-delivery-id="d-clip"]', element => element.scrollIntoView({ block: 'center' }))
  await shot('zh-CN-sent-media-tiles-light')
})

test('System › Agents and Debug info use the shared viewer', async () => {
  await load()
  await page.click('[data-prompt-framework-view]')
  await page.waitForSelector('[data-file-viewer-kind="markdown"] [data-file-viewer-rendered] h1')
  assert.equal(await page.$eval('[data-file-viewer-rendered] h1', element => element.textContent), 'Framework prompt')
  await page.click('[data-file-viewer-copy]')
  await page.waitForFunction(() => window.__fixture.copied.some(text => text.includes('You are **helpful**')))
  await closeViewer()

  assert.deepEqual(await page.$$eval('[data-prompt-layer]', items => items.map(item => item.dataset.promptLayer)), ['framework', 'operator', 'installation', 'memory:fixture'])
  await page.click('[data-prompt-operator-view]')
  await page.waitForSelector('[data-framework-prompt-model="local/wire"]')
  await page.waitForSelector('[data-file-viewer-rendered] h1')
  assert.equal(await page.$eval('[data-file-viewer-rendered] h1', element => element.textContent), 'Service instructions')
  await closeViewer()

  // A memory file opens in the viewer, without Code; Open in Code still takes it there to edit.
  // The layers panel is a fixed corner of the fixture page; its chip may lie below the viewport.
  await page.$eval('[data-prompt-file="USER.md"]', element => element.click())
  await page.waitForSelector('[data-file-viewer-rendered] h1')
  assert.equal(await page.$eval('[data-file-viewer-rendered] h1', element => element.textContent), 'About the user')
  assert((await fixture()).requests.some(request => request.includes('/vscode-web/fs/read-file?nodeId=master&path=%2Fdata%2Fagents%2Ffixture%2Fmemory%2FUSER.md')))
  assert.deepEqual((await fixture()).codeFolders, [])
  await page.click('[data-file-viewer-open-in-code]')
  await page.waitForSelector('[data-file-viewer]', { hidden: true })
  assert.deepEqual((await fixture()).codeFolders, [{ workspace: { nodeId: 'master', path: '/data/agents/fixture/memory' }, path: '/data/agents/fixture/memory/USER.md' }])

  await page.click('[aria-label="Open session options"]')
  await page.waitForSelector('[data-session-ui-settings-menu] details summary')
  await page.click('[data-session-ui-settings-menu] details summary')
  const debug = await page.waitForSelector('xpath///button[normalize-space()="Debug info"]')
  await debug.click()
  await page.waitForFunction(() => document.querySelector('[data-file-viewer-kind="json"]') && editorText().includes('"sessionId": "fixture/files"'))
  const before = (await fixture()).requests.filter(request => request.includes('/debug-file')).length
  await page.click('[data-file-viewer] button[aria-label="Refresh"]')
  await page.waitForFunction(count => window.__fixture.requests.filter(request => request.includes('/debug-file')).length > count, {}, before)
  await page.click('[data-file-viewer-copy]')
  await page.waitForFunction(() => window.__fixture.copied.some(text => text.includes('"sessionId": "fixture/files"')))
  await closeViewer()
})

test('the content decides text or binary: an ASCII PDF is binary, text that mentions a signature or has a binary-sounding name is text', async () => {
  await load()
  await viewFile('paper.pdf')
  await page.waitForSelector('[data-file-viewer-kind="unsupported"] [data-file-viewer-fallback] [data-file-viewer-new-tab]')
  await closeViewer()
  // The signature at offset 0 decides, whatever the name.
  await viewFile('scan.dat')
  await page.waitForSelector('[data-file-viewer-kind="unsupported"] [data-file-viewer-fallback]')
  await closeViewer()
  await viewFile('header-guide.json')
  await page.waitForFunction(() => document.querySelector('[data-file-viewer-kind="json"]') && editorText().includes('"prefix": "%PDF-"'))
  await closeViewer()
  await viewFile('libm.so')
  await page.waitForFunction(() => document.querySelector('[data-file-viewer-kind="text"]') && editorText().startsWith('/* GNU ld script */'))
  await closeViewer()
})

test('a missing file reads as unavailable, whatever its extension', async () => {
  await load()
  await clickLink(replyLink('missing.pdf'))
  // The stat fails, so the file actions stay available and View reports the read.
  await page.waitForFunction(() => { const view = document.querySelector('[role="menu"] [data-context-menu-key="view"]'); return view && !view.disabled })
  await page.click('[role="menu"] [data-context-menu-key="view"]')
  await page.waitForSelector('[data-file-viewer-kind="error"] [data-file-viewer-fallback]')
  assert.equal(await page.$eval('[data-file-viewer-fallback] [role="alert"]', element => element.textContent), 'File unavailable')
  assert.ok((await fixture()).requests.some(request => request.includes('read-file') && request.includes('missing.pdf')))
  await closeViewer()
})

test('JSON whose indented form would exceed the budget shows its source text', async () => {
  await load()
  await viewFile('deep.json')
  await page.waitForFunction(() => document.querySelector('[data-file-viewer-kind="json"]') && editorText().length > 0)
  assert.equal(await page.evaluate(() => editorText()), '['.repeat(3000) + ']'.repeat(3000))
  await page.click('[data-file-viewer-copy]')
  await page.waitForFunction(() => window.__fixture.copied.at(-1)?.length === 6000)
  await closeViewer()
})

test('a read that answers 413 disables a remote Download like a stat over the limit', async () => {
  await load()
  const link = replyLink('/srv/remote/growing.log')
  await openMenu(link)
  // 50 MiB at stat: not over the limit yet.
  assert.deepEqual((await menuKeys()).filter(item => item.disabled), [])
  await page.click('[role="menu"] [data-context-menu-key="view"]')
  await page.waitForSelector('[data-file-viewer-kind="error"] [data-file-viewer-fallback]')
  assert.equal(await page.$eval('[data-file-viewer-fallback] [role="alert"]', element => element.textContent), 'This file is too large to preview.')
  await page.waitForFunction(() => document.querySelector('[data-file-viewer-fallback] [data-file-viewer-download]')?.disabled === true)
  assert.equal(await page.$eval('[data-file-viewer-download-unavailable]', element => element.textContent), 'Over the 50 MB limit')
  assert.equal(await page.$('[data-file-viewer-new-tab]'), null)
  await closeViewer()
})

test('a file on another Node over the read limit offers no Download or new tab, with the reason', async () => {
  await load()
  const link = replyLink('/srv/remote/huge.iso')
  await page.$eval(link, element => element.scrollIntoView({ block: 'center' }))
  await page.click(link)
  // The reasons appear once the Node answers the stat.
  await page.waitForSelector('[role="menu"] [data-context-menu-reason]')
  const items = await page.$$eval('[role="menu"] [data-context-menu-key]', items => Object.fromEntries(items.map(item => [item.dataset.contextMenuKey, { disabled: item.disabled, reason: item.querySelector('[data-context-menu-reason]')?.textContent ?? null }])))
  assert.deepEqual(items.download, { disabled: true, reason: 'Over the 50 MB limit' })
  assert.deepEqual(items.newTab, { disabled: true, reason: 'Over the 50 MB limit' })
  assert.equal(items.view.disabled, false)
  await shot('menu-over-limit')
  await page.click('[role="menu"] [data-context-menu-key="view"]')
  await page.waitForSelector('[data-file-viewer-kind="error"] [data-file-viewer-fallback]')
  assert.equal(await page.$eval('[data-file-viewer-fallback] [data-file-viewer-download]', element => element.disabled), true)
  assert.equal(await page.$eval('[data-file-viewer-download-unavailable]', element => element.textContent), 'Over the 50 MB limit')
  assert.equal(await page.$('[data-file-viewer-new-tab]'), null)
  assert.ok(!(await fixture()).requests.some(request => request.includes('read-file') && request.includes('huge.iso')), 'the viewer does not request a file it knows is refused')
  await closeViewer()
})

test('focus stays in the viewer while a download is being signed', async () => {
  await load()
  await page.click('[data-delivery-id="d-bundle"] .reply-file-main')
  await page.waitForSelector('[data-file-viewer-kind="unsupported"] [data-file-viewer-download]')
  await page.evaluate(() => { window.__fixture.holdSign = true })
  await page.focus('[data-file-viewer-fallback] [data-file-viewer-download]')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.querySelector('[data-file-viewer-fallback] [data-file-viewer-download]')?.getAttribute('aria-disabled') === 'true')
  const inside = () => page.evaluate(() => !!document.activeElement?.closest('[data-file-viewer]'))
  assert.equal(await inside(), true)
  for (const shift of [false, false, true, true, true]) {
    if (shift) await page.keyboard.down('Shift')
    await page.keyboard.press('Tab')
    if (shift) await page.keyboard.up('Shift')
    assert.equal(await inside(), true)
  }
  // Even with focus on the page behind (a disabled control drops it there), Tab comes back in.
  await page.evaluate(() => document.activeElement?.blur())
  await page.keyboard.press('Tab')
  assert.equal(await inside(), true)
  // A second activation while pending does nothing.
  await page.focus('[data-file-viewer-fallback] [data-file-viewer-download]')
  await page.keyboard.press('Enter')
  await page.evaluate(() => { window.__fixture.holdSign = false; window.__fixture.releaseSign?.() })
  await page.waitForFunction(() => window.__fixture.downloads.filter(item => item.download === 'bundle.bin').length === 1)
  await closeViewer()
})

test('links in a viewed Markdown file resolve against its directory and open the same menu, layered over the viewer', async () => {
  await load()
  await viewFile('docs/guide.md')
  await page.waitForSelector('[data-file-viewer-kind="markdown"] [data-file-viewer-rendered] h1')
  const inViewer = label => `[data-file-viewer-rendered] a.foxwarm-code-link[data-code-label="${label}"]`
  const resolved = await page.$$eval('[data-file-viewer-rendered] a.foxwarm-code-link', links => links.map(link => [link.dataset.codeLabel, link.dataset.codeNode, link.dataset.codePath]))
  assert.deepEqual(resolved, [
    ['./other.md#setup', 'master', '/work/demo/docs/other.md'],
    ['../notes.txt#L2', 'master', '/work/demo/notes.txt'],
    ['../src', 'master', '/work/demo/src'],
    ['/work/demo/README.md', 'master', '/work/demo/README.md'],
  ])
  // URLs keep their ordinary handling: a confirmation before a new tab.
  await page.click('[data-file-viewer-rendered] a[href="https://example.com/"]')
  assert.equal((await fixture()).confirmed?.length, 1)
  assert.ok(await page.$('[data-file-viewer]'))

  // A same-document anchor renders without a destination (the shared Markdown sanitizer drops
  // it): clicking does nothing and leaves the app route alone.
  const hash = await page.evaluate(() => location.hash)
  const anchor = await page.evaluateHandle(() => [...document.querySelectorAll('[data-file-viewer-rendered] a')].find(link => link.textContent === 'the details'))
  assert.equal(await anchor.evaluate(link => link.getAttribute('href')), null)
  await anchor.click()
  assert.equal(await page.evaluate(() => location.hash), hash)
  assert.equal((await fixture()).confirmed.length, 1)
  assert.ok(await page.$('[data-file-viewer]'))

  // A directory gets Open in Code and Copy path; the path is the resolved one.
  await openMenu(inViewer('../src'))
  assert.deepEqual((await menuKeys()).map(item => item.key), ['code', 'copy'])
  await page.click('[role="menu"] [data-context-menu-key="copy"]')
  await page.waitForFunction(() => window.__fixture.copied.at(-1) === '/work/demo/src')
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))

  // Escape closes the menu first; the viewer stays.
  await openMenu(inViewer('../notes.txt#L2'))
  await shot('menu-in-viewer-light')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
  assert.equal(await page.$$eval('[data-file-viewer]', viewers => viewers.length), 1)
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.codeLabel), '../notes.txt#L2')

  // From the keyboard: Tab leaves the menu for the link and stays in the viewer; the find
  // shortcut doesn't reach the Chat behind it, from the menu or from the viewer.
  const searchFocused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Search messages')
  const inViewer1 = () => page.evaluate(() => !!document.activeElement?.closest('[data-file-viewer]'))
  await page.focus(inViewer('../notes.txt#L2'))
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.activeElement?.closest('[role="menu"]'))
  await page.keyboard.press('End')
  await page.keyboard.press('Tab')
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.codeLabel), '../notes.txt#L2')
  await page.keyboard.press('Tab')
  assert.equal(await inViewer1(), true)
  await page.focus(inViewer('../notes.txt#L2'))
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.activeElement?.closest('[role="menu"]'))
  await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control')
  assert.equal(await searchFocused(), false)
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest('[role="menu"]')), true)
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.codeLabel), '../notes.txt#L2')
  await clickLink(inViewer('../notes.txt#L2'))
  await page.waitForSelector('[role="menu"]')
  await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control')
  assert.equal(await searchFocused(), false)
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[role="menu"]'))
  assert.equal(await page.$$eval('[data-file-viewer]', viewers => viewers.length), 1)

  // View opens a second viewer above the first; Tab stays in it; Escape closes only it and
  // returns focus to the link in the first.
  await openMenu(inViewer('./other.md#setup'))
  await page.click('[role="menu"] [data-context-menu-key="view"]')
  await page.waitForFunction(() => document.querySelectorAll('[data-file-viewer]').length === 2)
  await page.waitForFunction(() => [...document.querySelectorAll('[data-file-viewer]')].at(-1).querySelector('[data-file-viewer-rendered] h1')?.textContent === 'Other page')
  const inTop = () => page.evaluate(() => !!document.activeElement?.closest('[data-file-viewer]') && document.activeElement.closest('[data-file-viewer]') === [...document.querySelectorAll('[data-file-viewer]')].at(-1))
  for (let step = 0; step < 6; step++) {
    await page.keyboard.press('Tab')
    assert.equal(await inTop(), true)
  }
  // The second viewer's links resolve against its own directory.
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[data-file-viewer]')].at(-1).querySelector('a.foxwarm-code-link')?.dataset.codePath), '/work/demo/docs/guide.md')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelectorAll('[data-file-viewer]').length === 1)
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.codeLabel), './other.md#setup')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer]'))

  // Open in Code from inside a viewer receives the resolved Node and path and closes the viewers.
  await viewFile('docs/guide.md')
  await page.waitForSelector('[data-file-viewer-rendered] h1')
  await openMenu(inViewer('../notes.txt#L2'))
  await page.click('[role="menu"] [data-context-menu-key="view"]')
  await page.waitForFunction(() => document.querySelectorAll('[data-file-viewer]').length === 2)
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelectorAll('[data-file-viewer]').length === 1)
  await openMenu(inViewer('../notes.txt#L2'))
  await page.click('[role="menu"] [data-context-menu-key="code"]')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer]') && !document.querySelector('[role="menu"]'))
  assert.deepEqual((await fixture()).codeOpened.at(-1), { label: '../notes.txt#L2', lines: { startLine: 2 }, target: { nodeId: 'master', resolvedPath: '/work/demo/notes.txt' } })
  assert.equal(await page.evaluate(() => location.hash), hash)
})

test('the menu inside a viewed Markdown file, dark', async () => {
  if (!shots) return
  await load('dark')
  await viewFile('docs/guide.md')
  await page.waitForSelector('[data-file-viewer-rendered] h1')
  await openMenu('[data-file-viewer-rendered] a.foxwarm-code-link[data-code-label="../notes.txt#L2"]')
  await shot('menu-in-viewer-dark')
  await page.keyboard.press('Escape')
  await closeViewer()
})
