import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'
import { screenshotDir } from './screenshots.mjs'

// Markdown in a theme with `markdown: 'themed'` takes its colors from the theme, readable in replies
// and in user bubbles; Classic keeps the Typography plugin's own grays.
const webui = new URL('..', import.meta.url).pathname
const shots = screenshotDir(import.meta.url)
const SAMPLE = [
  '## Release notes', 'Plain text with **bold words**, *emphasis*, `inline code` and [a link](https://example.invalid/).',
  '- First point\n- Second point\n\n1. One\n2. Two', '> A quoted sentence with **bold**.', '---',
  '| Name | State |\n| --- | --- |\n| Build | Passed |\n| Tests | Running |', '```js\n// comment\nconst total = sum(1, "two")\n```',
].join('\n\n')
let browser, page, server, origin

before(async () => {
  const assets = join(webui, 'dist/assets')
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the Markdown color test')
  const css = await readFile(join(assets, cssName), 'utf8')
  const bundle = await build({
    absWorkingDir: webui,
    stdin: { contents: `
      import { createRoot } from 'react-dom/client'
      import { MarkdownContent, MessageMarkdownSurface } from './src/components/AssistantMarkdown'
      import QuestionContent from './src/components/QuestionContent'
      import { initializeThemeRuntime, setThemeSelection } from './src/theme'
      const params = new URLSearchParams(location.search)
      initializeThemeRuntime()
      setThemeSelection({ themeId: params.get('theme'), colorMode: params.get('mode') })
      const text = ${JSON.stringify(SAMPLE)}
      createRoot(document.getElementById('root')).render(<main className="grid min-h-screen grid-cols-2 gap-6 bg-fw-canvas p-6">
        <div data-surface="reply"><MessageMarkdownSurface><MarkdownContent text={text} /></MessageMarkdownSurface></div>
        <div><div data-surface="user" className="foxwarm-user-message-bubble rounded-lg bg-fw-user-surface px-3 py-2 text-fw-user-text"><QuestionContent text={text} userBubble /></div></div>
      </main>)
    `, loader: 'tsx', resolveDir: webui, sourcefile: 'markdown-colors-fixture.tsx' },
    jsx: 'automatic', bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, outdir: 'out',
    alias: webuiReactAliases, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent',
  })
  const js = bundle.outputFiles.find(file => file.path.endsWith('.js')).text
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script>${js.replace(/<\/script/gi, '<\\/script')}</script></body></html>`
  server = createServer((_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(html) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
  await page.setViewport({ width: 1100, height: 760, deviceScaleFactor: 1.5 })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

/** Text color of each part against what is painted behind it, and the theme's own token values. */
const colors = () => page.evaluate(() => {
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })
  const paint = layers => { context.fillStyle = '#fff'; context.fillRect(0, 0, 1, 1); for (const layer of layers) { context.fillStyle = layer; context.fillRect(0, 0, 1, 1) } return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3) }
  const luminance = rgb => rgb.map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
  const token = name => paint([getComputedStyle(document.documentElement).getPropertyValue(`--foxwarm-color-${name}`)]).join()
  const parts = { text: 'p', heading: 'h2', bold: 'p strong', link: 'p a', code: 'p code', quote: 'blockquote p', quoteBold: 'blockquote strong', tableHead: 'th', tableCell: 'td', block: 'pre code' }
  const read = {}
  for (const surface of document.querySelectorAll('[data-surface]')) for (const [part, selector] of Object.entries(parts)) {
    const element = surface.querySelector(selector)
    const behind = []
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      const tint = style.backgroundImage.match(/^linear-gradient\((.+?\)), /)
      behind.unshift(style.backgroundColor, ...(tint ? [tint[1]] : []))
    }
    const ground = paint(behind), ink = paint([...behind, getComputedStyle(element).color])
    const [a, b] = [luminance(ink), luminance(ground)].sort((x, y) => y - x)
    read[`${surface.dataset.surface} ${part}`] = { ink: ink.join(), ratio: (a + 0.05) / (b + 0.05) }
  }
  const marker = getComputedStyle(document.querySelector('[data-surface="reply"] ul li'), '::marker').color
  const counter = getComputedStyle(document.querySelector('[data-surface="reply"] ol li'), '::marker').color
  return { read, marker: paint([marker]).join(), counter: paint([counter]).join(), tokens: Object.fromEntries(['text', 'text-strong', 'text-muted', 'text-subtle', 'user-text'].map(name => [name, token(name)])) }
})

test('themed Markdown takes the theme colors and stays readable in replies and user bubbles', async () => {
  for (const theme of ['foxwarm.foxwarm', 'foxwarm.paper', 'foxwarm.fox-den', 'foxwarm.default']) for (const mode of ['light', 'dark']) {
    await page.goto(`${origin}/?theme=${theme}&mode=${mode}`)
    await page.waitForSelector('[data-surface="user"] pre')
    if (shots) await page.screenshot({ path: join(shots, `markdown-${theme}-${mode}.png`), captureBeyondViewport: false })
    if (theme === 'foxwarm.default') { assert.equal(await page.$eval('html', root => root.dataset.foxwarmMarkdownColors), 'standard'); continue }
    const { read, marker, counter, tokens } = await colors()
    const at = `${theme} ${mode}`
    for (const part of ['heading', 'bold', 'quote', 'quoteBold', 'tableHead']) assert.equal(read[`reply ${part}`].ink, tokens['text-strong'], `${at} ${part}`)
    for (const part of ['text', 'tableCell']) assert.equal(read[`reply ${part}`].ink, tokens.text, `${at} ${part}`)
    assert.deepEqual([marker, counter], [tokens['text-subtle'], tokens['text-muted']], `${at} markers`)
    for (const part of ['text', 'heading', 'bold', 'link', 'code', 'quote', 'quoteBold', 'tableHead', 'tableCell', 'block']) assert.equal(read[`user ${part}`].ink, tokens['user-text'], `${at} user ${part}`)
    for (const [part, { ratio }] of Object.entries(read)) assert.ok(ratio >= 4.5, `${at} ${part}: ${ratio.toFixed(2)}`)
  }
})
