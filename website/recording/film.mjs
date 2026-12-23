#!/usr/bin/env node
// Renders the hero recording as one film for review or sharing: the built page's own captions, frames and
// layout, one screenshot per film frame. Run after `npm run build`.
//
//   node website/recording/film.mjs --lang zh --out hero-zh.mp4 [--theme light]
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const puppeteer = createRequire(resolve(import.meta.dirname, '../../packages/webui/package.json'))('puppeteer-core')
const { values: options } = parseArgs({ options: { lang: { type: 'string' }, out: { type: 'string' }, theme: { type: 'string', default: 'light' } } })
if (!options.lang || !options.out) throw new Error('Usage: film.mjs --lang zh|en --out <file.mp4>')
const dist = resolve(import.meta.dirname, '../dist')
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webp': 'image/webp', '.woff2': 'font/woff2' }
const FPS = 25

const server = createServer(async (request, response) => {
  let path = join(dist, decodeURIComponent(new URL(request.url, 'http://localhost').pathname))
  if (await stat(path).then(entry => entry.isDirectory(), () => false)) path = join(path, 'index.html')
  const body = await readFile(path).catch(() => null)
  if (!body) return response.writeHead(404).end()
  const headers = { 'content-type': types[extname(path)] ?? 'application/octet-stream', 'accept-ranges': 'bytes' }
  const range = /bytes=(\d+)-(\d*)/.exec(request.headers.range ?? '')
  if (!range) return response.writeHead(200, headers).end(body)
  const start = Number(range[1]), end = range[2] ? Number(range[2]) : body.length - 1
  response.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${body.length}` }).end(body.subarray(start, end + 1))
}).listen(0, '127.0.0.1')
await once(server, 'listening')

const browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--hide-scrollbars'] })
try {
  const page = await browser.newPage()
  await page.setViewport({ width: 1340, height: 700, deviceScaleFactor: 1.2 })
  await page.evaluateOnNewDocument(theme => { localStorage.setItem('starlight-theme', theme) }, options.theme)
  await page.goto(`http://127.0.0.1:${server.address().port}${options.lang === 'zh' ? '/zh/' : '/'}`, { waitUntil: 'load' })
  await page.addStyleTag({ content: '.site-header, .launch-head, .launch-meta, .rec figcaption, main > :not(.launch) { display: none !important } .launch { min-height: 700px; padding-top: 20px } .rec-stage { width: 100% !important }' })
  await page.waitForSelector('.rec[data-started]', { timeout: 20000 })
  await page.evaluate(() => { document.querySelector('.rec-toggle').click(); scrollTo(0, 0) })
  const { duration, beats } = await page.evaluate(() => JSON.parse(document.querySelector('.rec').dataset.timeline))
  const encoder = spawn(process.env.FFMPEG || 'ffmpeg', ['-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-', '-c:v', 'libx264', '-preset', 'slow', '-crf', '22', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=gbrp,scale=out_range=tv:out_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=yuv420p', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-movflags', '+faststart', resolve(options.out)], { stdio: ['pipe', 'inherit', 'inherit'] })
  const finished = once(encoder, 'exit')
  let shown = -1
  for (let index = 0; index < Math.floor(duration * FPS); index++) {
    const time = index / FPS, beat = beats.findLastIndex(start => start <= time)
    await page.evaluate(async (time, beat, changed) => {
      const root = document.querySelector('.rec')
      root.style.setProperty('--at', time)
      root.dataset.beat = beat
      root.querySelectorAll('[data-rec-beat]').forEach((button, position) => position === beat ? button.setAttribute('aria-current', 'step') : button.removeAttribute('aria-current'))
      await Promise.all([...root.querySelectorAll('video')].map(video => new Promise(done => { video.addEventListener('seeked', done, { once: true }); video.currentTime = time + .001 })))
      // CSS transitions follow film time instead of the time a screenshot takes.
      if (changed) root.getBoundingClientRect()
      for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = (time - (animation.startedAt ??= time)) * 1000 }
    }, time, beat, beat !== shown)
    shown = beat
    if (!encoder.stdin.write(await page.screenshot({ type: 'jpeg', quality: 95, captureBeyondViewport: false }))) await once(encoder.stdin, 'drain')
  }
  encoder.stdin.end()
  const [code] = await finished
  if (code) throw new Error(`The encoder exited with ${code}.`)
} finally {
  await browser.close()
  server.close()
}
