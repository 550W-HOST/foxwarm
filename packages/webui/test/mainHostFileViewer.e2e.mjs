// The file-link menu and the shared file viewer against a real Main: Markdown file links in a
// reply, a file sent with send_file, Code's stat/read routes (including the raw new-tab view)
// and the code editor's text view, in light and dark. chatFileViewer.e2e.mjs covers the menu and viewer
// rules in a fixture.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { clipWebm, toneWav } from './mediaFixtures.mjs'
import { screenshotDir } from './screenshots.mjs'

// Optional evidence directory for screenshots.
const shots = screenshotDir(import.meta.url)
const theme = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
const fixture = await createHostFixture('file-viewer', {
  onPage: page => page.evaluateOnNewDocument(light => {
    if (!localStorage.getItem('foxwarm_timeline_view_v1')) localStorage.setItem('foxwarm_timeline_view_v1', 'detailed')
    if (!localStorage.getItem('foxwarm_theme_selection_v3')) localStorage.setItem('foxwarm_theme_selection_v3', light)
  }, theme('light')),
})
const failures = []
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
// The Session has no recorded cwd, so the reply links name absolute paths on the read call's Node.
const at = name => join(fixture.work, name)
const reply = `Here they are:\n\n[notes](${at('notes.txt#L2-L3')}), [readme](${at('README.md')}), [data](${at('data.json')}), [chart](${at('chart.png')}), [archive](${at('archive.zip')}), [paper](${at('paper.pdf')}), [page](${at('page.html')}), [clip](${at('clip.webm')}), [tone](${at('tone.wav')}), [the guide](${at('docs/guide.md')}) and [the sources](${at('src')}). VIEWER-DONE`
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    const answered = body.input.some(row => row.type === 'function_call_output' && row.call_id === 'viewer-read')
    const output = answered
      ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] }]
      : [call('viewer-read', 'read', { filePath: 'notes.txt', startLine: 2, endLine: 3 }), call('viewer-send', 'send_file', { filePath: join(fixture.work, 'report.md') }), call('viewer-send-clip', 'send_file', { filePath: join(fixture.work, 'clip.webm') })]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
// Taller than the viewer, with one line far wider than it (line 5), so the editor scrolls on both axes.
await writeFile(join(fixture.work, 'notes.txt'), Array.from({ length: 60 }, (_, index) => `line ${index + 1}: ${index % 7 === 0 ? 'a longer line that keeps going so the wrap toggle has something to fold when the viewer is narrow' : index === 4 ? 'wide-'.repeat(120) + 'end' : 'notes'}`).join('\n') + '\n')
await mkdir(join(fixture.work, 'docs'), { recursive: true })
await writeFile(join(fixture.work, 'docs/guide.md'), '# Guide\n\nSee [the notes](../notes.txt#L2) and [the readme](../README.md).\n')
await writeFile(join(fixture.work, 'README.md'), '# Tidepool\n\nA small **demo** project.\n\n- Fast\n- Simple\n\n```js\nconsole.log("hello")\n```\n')
await writeFile(join(fixture.work, 'data.json'), '{"name":"tidepool","id":9007199254740993,"ratio":1e400,"tags":["a","b"],"nested":{"enabled":true,"limits":{"cpu":2}}}')
// A valid PDF without compressed streams: every byte is ASCII.
await writeFile(join(fixture.work, 'paper.pdf'), '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n')
await writeFile(join(fixture.work, 'chart.png'), await sharp({ create: { width: 320, height: 200, channels: 3, background: '#0ea5e9' } }).png().toBuffer())
await writeFile(join(fixture.work, 'archive.zip'), Buffer.from([80, 75, 3, 4, 20, 0, 0, 0, 8, 0, 0, 0, 1, 2, 3]))
await writeFile(join(fixture.work, 'page.html'), '<!doctype html><title>Report</title><h1>Report</h1>')
await writeFile(join(fixture.work, 'clip.webm'), await clipWebm())
await writeFile(join(fixture.work, 'tone.wav'), toneWav(3))
await writeFile(join(fixture.work, 'report.md'), '# Weekly report\n\nEverything is **green**.\n')
await mkdir(join(fixture.work, 'src'), { recursive: true }); await writeFile(join(fixture.work, 'src/index.ts'), 'export {}\n')

const link = name => `[data-chat-timeline="committed"] a.foxwarm-code-link[data-code-label="${at(name)}"]`
const menuKeys = page => page.$$eval('[role="menu"] [data-context-menu-key]', items => items.map(item => item.dataset.contextMenuKey))
const shot = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, name + '.png') }) }
// A real mouse click on a point of the link that the link itself receives, once the link holds
// still. The centre of a link that wraps may not be on the link.
async function clickLink(page, selector) {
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
async function openMenu(page, label) {
  await clickLink(page, link(label))
  await page.waitForSelector('[role="menu"] [data-context-menu-key="code"]')
  await page.waitForFunction(() => ![...document.querySelectorAll('[role="menu"] [data-context-menu-key]')].some(item => item.disabled), { polling: 100 })
}
async function view(page, label) {
  await openMenu(page, label)
  await page.click('[role="menu"] [data-context-menu-key="view"]')
}
async function close(page) {
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer]') && !document.querySelector('[data-image-preview]'), { polling: 100 })
}
const editorText = page => page.evaluate(() => [...document.querySelectorAll('[data-file-viewer] .cm-line')].map(line => line.textContent).join('\n'))
// Syntax-highlighted tokens in the viewer: the language for the file loaded.
// The player shows, loads its metadata without playing, and seeks; it returns the player's source.
async function checkPlayer(page, kind, duration) {
  await page.waitForSelector(`[data-file-viewer-kind="${kind}"] [data-file-viewer-player]`)
  await page.waitForFunction(() => document.querySelector('[data-file-viewer-player]')?.readyState >= 1, { polling: 100 })
  const loaded = await page.$eval('[data-file-viewer-player]', element => ({ src: element.getAttribute('src'), duration: element.duration, paused: element.paused }))
  assert(Math.abs(loaded.duration - duration) < 0.2 && loaded.paused, JSON.stringify(loaded))
  const time = await page.$eval('[data-file-viewer-player]', element => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no seeked event')), 10000)
    element.addEventListener('seeked', () => { clearTimeout(timer); resolve(element.currentTime) }, { once: true })
    element.currentTime = 2.5
  }))
  assert(Math.abs(time - 2.5) < 0.05, 'seeked to ' + time)
  return new URL(loaded.src, page.url())
}
const highlightedTokens = page => page.$$eval('[data-file-viewer] .cm-line span[class]', spans => spans.length)

// The text scrolls inside the editor's own scroller, vertically and, with wrap off, horizontally;
// the dialog and the page stay put.
const viewerGeometry = page => page.evaluate(() => {
  const scroller = document.querySelector('[data-file-viewer] .cm-scroller'), dialog = document.querySelector('[data-file-viewer]')
  const box = scroller.getBoundingClientRect(), frame = dialog.getBoundingClientRect()
  return { scrollTop: scroller.scrollTop, scrollLeft: scroller.scrollLeft, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight, scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth,
    x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2, inside: box.bottom <= frame.bottom + 1 && box.bottom <= innerHeight, page: document.scrollingElement.scrollTop + document.scrollingElement.scrollLeft }
})
async function checkViewerScrolling(page) {
  const start = await viewerGeometry(page)
  assert(start.scrollHeight > start.clientHeight + 200 && start.inside, 'viewer editor bounded by the dialog: ' + JSON.stringify(start))
  await page.mouse.move(start.x, start.y)
  await page.mouse.wheel({ deltaY: 400 })
  await until(async () => (await viewerGeometry(page)).scrollTop > 0, 'wheel scrolls the viewer text')
  await page.mouse.wheel({ deltaY: -2000 })
  await until(async () => (await viewerGeometry(page)).scrollTop === 0, 'wheel back to the top')
  await page.click('[data-file-viewer] [data-file-viewer-wrap]')
  await until(async () => { const now = await viewerGeometry(page); return now.scrollWidth > now.clientWidth + 500 }, 'unwrapped long line overflows the scroller')
  await page.mouse.move(start.x, start.y)
  await page.mouse.wheel({ deltaX: 400 })
  await until(async () => (await viewerGeometry(page)).scrollLeft > 0, 'horizontal wheel scrolls the viewer text')
  assert.equal((await viewerGeometry(page)).page, 0, 'page not scrolled')
}

async function pass(page, mode) {
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('VIEWER-DONE'), { polling: 100 })
  await openMenu(page, 'notes.txt#L2-L3')
  assert.deepEqual(await menuKeys(page), ['view', 'code', 'download', 'copy', 'newTab'])
  await shot(page, `menu-${mode}`)
  await page.keyboard.press('Escape')
  await openMenu(page, 'src')
  assert.deepEqual(await menuKeys(page), ['code', 'copy'])
  await page.keyboard.press('Escape')

  await view(page, 'notes.txt#L2-L3')
  await page.waitForSelector('[data-file-viewer-kind="text"] [data-editor-ready="true"] .cm-lineNumbers')
  await until(async () => (await editorText(page)).includes('line 1: a longer line'), 'editor text')
  // Tab runs through the toolbar and the text: from Close into the editor, then around.
  const focused = selector => page.evaluate(selector => !!document.activeElement?.matches(selector), selector)
  await page.focus('[data-file-viewer] button[aria-label="Close"]')
  await page.keyboard.press('Tab')
  assert(await focused('[data-file-viewer] .cm-content'), 'Tab from Close reaches the text')
  await page.keyboard.press('Tab')
  assert(await focused('[data-file-viewer] [data-file-viewer-wrap]'), 'Tab from the text wraps to the first control')
  await page.keyboard.down('Shift'); await page.keyboard.press('Tab'); await page.keyboard.up('Shift')
  assert(await focused('[data-file-viewer] .cm-content'), 'Shift+Tab from the first control reaches the text')
  await shot(page, `viewer-text-${mode}`)
  await checkViewerScrolling(page)
  await close(page)

  await view(page, 'README.md')
  await page.waitForSelector('[data-file-viewer-kind="markdown"] [data-file-viewer-rendered] h1')
  await shot(page, `viewer-markdown-${mode}`)
  await page.click('[data-file-viewer-markdown-mode] button[aria-pressed="false"]')
  await until(async () => (await editorText(page)).includes('# Tidepool'), 'Markdown source')
  await close(page)

  await view(page, 'data.json')
  await until(async () => (await editorText(page)).includes('"name": "tidepool"'), 'pretty JSON')
  await until(async () => (await highlightedTokens(page)) > 0, 'JSON highlighting')
  const json = await editorText(page)
  assert(json.includes('"id": 9007199254740993') && json.includes('"ratio": 1e400'), json)
  await close(page)

  await view(page, 'paper.pdf')
  await page.waitForSelector('[data-file-viewer-kind="unsupported"] [data-file-viewer-fallback] [data-file-viewer-new-tab]')
  await close(page)

  await view(page, 'chart.png')
  await page.waitForFunction(() => document.querySelector('[data-image-preview] img')?.naturalWidth === 320, { polling: 100 })
  await shot(page, `viewer-image-${mode}`)
  await close(page)

  await view(page, 'archive.zip')
  await page.waitForSelector('[data-file-viewer-kind="unsupported"] [data-file-viewer-fallback] [data-file-viewer-download]')
  await shot(page, `viewer-unsupported-${mode}`)
  await close(page)

  // Video and audio play from the Main server's path download, inline with byte ranges.
  await view(page, 'clip.webm')
  const clip = await checkPlayer(page, 'video', 4)
  assert.deepEqual([clip.pathname.endsWith('/download'), clip.searchParams.get('path'), clip.searchParams.get('preview')], [true, at('clip.webm'), '1'])
  await shot(page, `viewer-video-${mode}`)
  await close(page)
  await view(page, 'tone.wav')
  await checkPlayer(page, 'audio', 3)
  await shot(page, `viewer-audio-${mode}`)
  await close(page)

  const sentReport = '[data-reply-files] .reply-file-main[aria-label="View report.md"]'
  await page.$eval(sentReport, element => element.scrollIntoView({ block: 'center' }))
  await page.click(sentReport)
  await page.waitForSelector('[data-file-viewer-kind="markdown"] [data-file-viewer-rendered] h1')
  assert.equal(await page.$eval('[data-file-viewer-rendered] h1', element => element.textContent), 'Weekly report')
  await shot(page, `viewer-sent-file-${mode}`)
  await close(page)
  await page.click('[data-reply-files] .reply-file-main[aria-label="View clip.webm"]')
  await checkPlayer(page, 'video', 4)
  await close(page)
}

let failed = false
try {
  if (shots) await mkdir(shots, { recursive: true })
  await fixture.start()
  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'file-viewer' })
  assert.equal(created.status, 200)
  const sessionId = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(sessionId)
  const page = await fixture.openApp()
  await page.setViewport({ width: 1200, height: 860 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await page.waitForSelector('[data-chat-timeline="committed"]')
  assert((await fixture.api('POST', route + '/message', { text: 'Show me the files.' })).status < 300)
  await until(async () => {
    const history = (await fixture.api('GET', route + '/history')).body
    return !history.session?.busy && JSON.stringify(history.messages).includes('VIEWER-DONE') && history
  }, 'file viewer turn')

  await pass(page, 'light')


  // The raw new-tab view: typed by extension, sandboxed except for PDF, administrator cookie only.
  const raw = await page.evaluate(async () => {
    const link = document.querySelector('a.foxwarm-code-link[data-code-label$="/page.html"]')
    const url = new URL('api/vscode-web/fs/read-file', location.href)
    url.search = new URLSearchParams({ nodeId: link.dataset.codeNode, path: link.dataset.codePath, inline: '1' }).toString()
    const response = await fetch(url)
    return { status: response.status, type: response.headers.get('content-type'), csp: response.headers.get('content-security-policy'), disposition: response.headers.get('content-disposition') }
  })
  assert.equal(raw.status, 200)
  assert.match(raw.type, /^text\/html/)
  assert.match(raw.csp, /^sandbox/)
  assert.match(raw.disposition, /^inline/)

  // Byte ranges, which players need to seek (WebKit requires them for video): the Main server's path
  // download and Code's read route.
  const ranges = await page.evaluate(async path => {
    const read = async url => {
      const response = await fetch(url, { headers: { Range: 'bytes=100-199' } })
      return { status: response.status, range: response.headers.get('content-range'), accept: response.headers.get('accept-ranges'), type: response.headers.get('content-type'), length: (await response.arrayBuffer()).byteLength }
    }
    const download = new URL('download', location.href); download.search = new URLSearchParams({ path, preview: '1' }).toString()
    const code = new URL('api/vscode-web/fs/read-file', location.href); code.search = new URLSearchParams({ nodeId: 'master', path, inline: '1' }).toString()
    return { download: await read(download), code: await read(code) }
  }, at('clip.webm'))
  const size = (await clipWebm()).length
  for (const route of ['download', 'code']) assert.deepEqual(ranges[route], { status: 206, range: `bytes 100-199/${size}`, accept: 'bytes', type: 'video/webm', length: 100 }, route)

  // Debug info opens in the same viewer (System › Agents is covered by the fixture test).
  await page.click('[aria-label="Open session options"]')
  await page.waitForSelector('[data-session-ui-settings-menu] details summary')
  await page.click('[data-session-ui-settings-menu] details summary')
  await (await page.waitForSelector('xpath///button[normalize-space()="Debug info"]')).click()
  await page.waitForSelector('[data-file-viewer-kind="json"] [data-editor-ready="true"] .cm-lineNumbers')
  await until(async () => (await editorText(page)).includes('"sessionId"'), 'debug JSON')
  // Inspector JSON opens folded to level 2: the outer object and its first-level fields stay visible.
  assert(await page.$('[data-file-viewer] .cm-foldPlaceholder'), 'debug JSON folded to level 2')
  // The folding covers the whole snapshot, not only the part parsed first: no deeper line shows,
  // at the top or at the end.
  const deepLines = () => page.$$eval('[data-file-viewer] .cm-line', lines => lines.filter(line => /^ {3,}/.test(line.textContent)).map(line => line.textContent.slice(0, 60)))
  assert.deepEqual(await deepLines(), [], 'only the outer object and its fields show')
  await page.focus('[data-file-viewer] .cm-content')
  await page.keyboard.down('Control'); await page.keyboard.press('End'); await page.keyboard.up('Control')
  await until(async () => (await page.$$eval('[data-file-viewer] .cm-line', lines => lines.at(-1)?.textContent)) === '}', 'end of the snapshot')
  assert.deepEqual(await deepLines(), [], 'deep content near the end is folded too')
  const lastLine = await page.$$eval('[data-file-viewer] .cm-lineNumbers .cm-gutterElement', items => Math.max(...items.map(item => Number(item.textContent) || 0)))
  assert(lastLine > 150, 'a realistic snapshot: ' + lastLine + ' lines')
  await shot(page, 'viewer-debug-light')
  await close(page)

  await page.evaluate(selection => localStorage.setItem('foxwarm_theme_selection_v3', selection), theme('dark'))
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true)
  await sleep(200)
  await pass(page, 'dark')

  // Links in a viewed Markdown file resolve against its directory and open the same menu; View
  // layers a second viewer; Escape closes the top layer; Open in Code closes the viewers. It runs
  // last: the theme reload would restore the Code tab it opens, hidden, and that workbench takes
  // focus when it finishes loading, which closes menus and takes the keys of a later pass.
  await view(page, 'docs/guide.md')
  await page.waitForSelector('[data-file-viewer-rendered] a.foxwarm-code-link[data-code-label="../notes.txt#L2"]')
  const nested = '[data-file-viewer-rendered] a.foxwarm-code-link[data-code-label="../notes.txt#L2"]'
  assert.equal(await page.$eval(nested, element => [element.dataset.codeNode, element.dataset.codePath].join(' ')), 'master ' + at('notes.txt'))
  const openNested = async () => {
    await clickLink(page, nested)
    await page.waitForFunction(() => { const view = document.querySelector('[role="menu"] [data-context-menu-key="view"]'); return view && !view.disabled }, { polling: 100 })
  }
  await openNested()
  await page.click('[role="menu"] [data-context-menu-key="view"]')
  await page.waitForFunction(() => document.querySelectorAll('[data-file-viewer]').length === 2, { polling: 100 })
  await until(async () => (await page.evaluate(() => [...document.querySelectorAll('[data-file-viewer]')].at(-1).querySelector('.cm-content')?.textContent ?? '')).includes('line 1:'), 'nested viewer text')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelectorAll('[data-file-viewer]').length === 1, { polling: 100 })
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.codeLabel), '../notes.txt#L2')
  await openNested()
  await page.click('[role="menu"] [data-context-menu-key="code"]')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer]') && !!document.querySelector('iframe[src*="vscode-web"]'), { polling: 100, timeout: 20000 })

  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'File links open the menu; View shows text, Markdown, JSON, images, seekable video and audio and the download fallback from a real Main, light and dark.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
