// The browser's own image menu and the full-screen viewer over Chat thumbnails, on a real Main:
// the menu acts on the original without moving the picture, the viewer stays while its activity
// gets more images, its thumbnail is folded away or its card opens, and a photo that is stored
// lying down keeps its place from the thumbnail to the original, in every frame.
//
// Runs in Chromium. FOXWARM_E2E_ENGINE=webkit runs the same checks in the WebKit of a
// development Node (/opt/webkit).
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import sharp from 'sharp'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'

const fixture = await createHostFixture('image-viewer')
const picture = (width, height, mean = 150) => sharp({ create: { width, height, channels: 3, background: '#000', noise: { type: 'gaussian', mean, sigma: 40 } } })
const call = (id, file) => ({ type: 'function_call', call_id: id, name: 'read', arguments: JSON.stringify({ filePath: file }) })
const say = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
const first = ['tall.png', 'photo.jpg', 'long.jpg', ...Array.from({ length: 7 }, (_, index) => `shot-${index}.png`)]
// The live turn waits for these before it reads another image, and before it ends.
const gates = {}
const gate = name => (gates[name] ??= Promise.withResolvers())
const failures = []
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const { input } = JSON.parse(raw)
    const steps = input.filter(row => row.type === 'function_call').length
    const live = raw.includes('Look slowly')
    if (live && steps === first.length) await gate('more').promise
    if (live && steps === first.length + 1) await gate('end').promise
    const output = !steps ? first.map((file, index) => call('look-' + index, file)) : live && steps === first.length ? [call('more', 'shot-7.png')] : [say('ALL-SEEN')]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
const save = (name, image) => image.toFile(join(fixture.work, name))
await Promise.all([
  save('tall.png', picture(400, 5000).png()),
  // Stored lying down, shown standing: 640x1280, and 600x3200 beyond the tall limit.
  save('photo.jpg', picture(1280, 640).jpeg().withMetadata({ orientation: 6 })),
  save('long.jpg', picture(3200, 600).jpeg().withMetadata({ orientation: 6 })),
  ...Array.from({ length: 8 }, (_, index) => save(`shot-${index}.png`, picture(800, 500 + index).png())),
])

/** The few browser calls that Puppeteer and Playwright spell differently. */
async function openBrowser() {
  if (process.env.FOXWARM_E2E_ENGINE === 'webkit') {
    const { webkit } = await import('/opt/webkit/index.mjs')
    const browser = await webkit.launch()
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage()
    return {
      browser, page, resize: (width, height) => page.setViewportSize({ width, height }), init: (script, value) => page.addInitScript(script, value),
      waitFor: (check, value) => page.waitForFunction(check, value, { timeout: 20000 }),
      intercept: handle => page.route(url => url.pathname.includes('/blobs/'), async route => { await handle(new URL(route.request().url())); await route.continue().catch(() => {}) }),
    }
  }
  const browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  const page = await browser.newPage(); await page.setViewport({ width: 1280, height: 900 })
  return {
    browser, page, resize: (width, height) => page.setViewport({ width, height }), init: (script, value) => page.evaluateOnNewDocument(script, value),
    waitFor: (check, value) => page.waitForFunction(check, { timeout: 20000 }, value),
    intercept: async handle => {
      await page.setRequestInterception(true)
      page.on('request', async request => {
        const url = new URL(request.url())
        if (url.pathname.includes('/blobs/')) await handle(url)
        await request.continue().catch(() => {})
      })
    },
  }
}

let ui, failed = false
try {
  await fixture.start()
  const history = async id => (await fixture.api('GET', `/api/sessions/${id}/history`)).body
  const start = async (id, text) => {
    await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id })
    assert((await fixture.api('POST', `/api/sessions/${id}/message`, { text })).status < 300)
  }
  await start('done', 'Look at these')
  await until(async () => JSON.stringify((await history('done')).messages.slice(-1)).includes('ALL-SEEN'), 'finished turn', 60000)

  ui = await openBrowser()
  const { page, waitFor } = ui
  // Requests for originals, and a gate that holds them back.
  const originals = []
  let hold = null
  // FOXWARM_E2E_CPU=4 slows Chromium's page down by that factor.
  if (process.env.FOXWARM_E2E_CPU) await page.emulateCPUThrottling(Number(process.env.FOXWARM_E2E_CPU))
  await ui.intercept(async url => {
    if (url.searchParams.has('thumb')) return
    originals.push(url.pathname.split('/').at(-1))
    await hold?.promise
  })
  await ui.init(() => {
    if (!localStorage.getItem('foxwarm_timeline_view_v1')) localStorage.setItem('foxwarm_timeline_view_v1', 'conversation')
    // History from before `turned` was recorded.
    if (sessionStorage.getItem('old-history')) {
      const parse = JSON.parse
      JSON.parse = (text, reviver) => parse(typeof text === 'string' ? text.replaceAll(',"turned":true', '') : text, reviver)
      Response.prototype.json = async function () { return JSON.parse(await this.text()) }
    }
  })
  await page.goto(fixture.origin)
  await page.waitForSelector('input[type="password"]'); await page.type('input[type="password"]', fixture.token); await page.click('button[type="submit"]')
  const ready = async id => {
    await waitFor(() => window.foxwarmTest && !document.querySelector('[data-fox-splash]'))
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
    await waitFor(() => document.querySelector('[data-image-strip] img'))
    await waitFor(() => [...document.querySelectorAll('[data-image-strip] img')].every(image => {
      const box = image.getBoundingClientRect()
      return box.bottom < 0 || box.top > innerHeight || image.complete && image.naturalWidth > 0
    }))
    await sleep(300)
  }
  const reopen = async (id, view = 'conversation', old = false) => {
    await page.evaluate(({ view, old }) => { localStorage.setItem('foxwarm_timeline_view_v1', view); if (old) sessionStorage.setItem('old-history', '1'); else sessionStorage.removeItem('old-history') }, { view, old })
    await page.reload(); await ready(id)
  }
  const boxOf = selector => page.$eval(selector, element => { const { x, y, width, height } = element.getBoundingClientRect(); return { x, y, width, height } })
  const rounded = async selector => Object.values(await boxOf(selector)).map(Math.round)
  const tile = index => `[data-image-strip] .foxwarm-image-item:nth-of-type(${index})`
  const position = () => page.$eval('[data-image-preview-position]', element => element.textContent)
  const shown = () => page.$eval('[data-preview-original]', image => image.src)
  const close = async () => { await page.keyboard.press('Escape'); await waitFor(() => !document.querySelector('[data-image-preview]')) }
  const pixels = async clip => sharp(await page.screenshot({ clip, captureBeyondViewport: false })).removeAlpha().raw().toBuffer()
  const difference = (one, other) => one.reduce((sum, value, index) => sum + Math.abs(value - other[index]), 0) / one.length

  // What the viewer shows in each frame, from now until `frames` reads it: before the browser
  // measures and paints the frame, when a size may still be missing but not wrong, and after.
  const watch = () => page.evaluate(() => {
    const frames = window.viewerFrames = [], { port1, port2 } = new MessageChannel()
    const note = painted => {
      const thumbnail = document.querySelector('[data-preview-thumbnail]'), original = document.querySelector('[data-preview-original]')
      if (original) {
        const { x, y, width, height } = (thumbnail ?? original).getBoundingClientRect()
        if (painted || width) frames.push({ src: original.src, painted, thumbnail: !!thumbnail, box: [x, y, width, height].map(Math.round) })
      }
    }
    const frame = () => { if (window.viewerFrames === frames) { note(false); port2.postMessage(null) } }
    port1.onmessage = () => { if (window.viewerFrames === frames) { note(true); requestAnimationFrame(frame) } }
    requestAnimationFrame(frame)
  })
  const frames = () => page.evaluate(() => {
    const frames = window.viewerFrames, { src } = document.querySelector('[data-preview-original]')
    window.viewerFrames = null
    return frames.filter(frame => frame.src === src)
  })

  await ready('done')

  // The browser's menu: a right press puts the original under the pointer, in the same place.
  assert.deepEqual(originals, [])
  const clip = await boxOf(tile(1))
  const inner = { x: clip.x + 4, y: clip.y + 4, width: clip.width - 8, height: clip.height - 8 }
  await page.mouse.move(clip.x + 20, clip.y + 20); await sleep(400)
  const before = await pixels(inner)
  hold = Promise.withResolvers()
  await page.evaluate(() => addEventListener('contextmenu', event => { window.menu = { source: document.elementFromPoint(event.clientX, event.clientY).src, prevented: event.defaultPrevented } }))
  await page.mouse.down({ button: 'right' })
  const pressed = await page.$eval(tile(1) + ' img', image => ({ source: image.src, draggable: image.draggable }))
  assert(!pressed.source.includes('thumb'), 'the original is there before the menu'); assert.equal(pressed.draggable, false)
  await page.mouse.up({ button: 'right' })
  await waitFor(() => window.menu)
  const menu = await page.evaluate(() => window.menu)
  assert.equal(menu.source, pressed.source); assert.equal(menu.prevented, false)
  await sleep(300)
  assert(difference(before, await pixels(inner)) < 1, 'the thumbnail stays until the original is there')
  hold.resolve(); hold = null
  await waitFor(() => document.querySelector('[data-image-strip] img').naturalHeight === 5000)
  await sleep(300)
  // Noise scaled by the browser instead of the server: alike, not equal. A whole tall image would be a line.
  assert.deepEqual(await rounded(tile(1)), Object.values(clip).map(Math.round))
  assert.equal(await page.$eval(tile(1) + ' img', image => getComputedStyle(image).objectFit), 'cover')
  assert(difference(before, await pixels(inner)) < 25, 'the same part shows')
  // The keyboard's menu key, and Android's long press, only send the event. A touch that may scroll loads nothing.
  await page.$eval(tile(2), element => element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', button: 0 })))
  assert((await page.$eval(tile(2) + ' img', image => image.src)).includes('thumb'))
  await page.$eval(tile(2), element => element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  assert(!(await page.$eval(tile(2) + ' img', image => image.src)).includes('thumb'))
  await page.keyboard.press('Escape')

  // Photos stored lying down: standing tiles, the longest cut like other tall images.
  for (const old of [false, true]) {
    await reopen('done', 'conversation', old)
    const tiles = await page.$$eval('[data-image-strip] .foxwarm-image-item', items => items.slice(0, 3).map(item => { const box = item.getBoundingClientRect(); return [Math.round(box.width), box.height, !!item.querySelector('.object-cover')] }))
    assert.deepEqual(tiles, [[64, 96, true], [48, 96, false], [64, 96, true]], old ? 'old history' : 'new history')
    // From the first frame on, the thumbnail has the place and size of the original. An original
    // that the browser still has replaces it at once, so each frame is checked, not one moment.
    const settled = async (index, [width, height]) => {
      await waitFor(index => {
        const original = document.querySelector('[data-preview-original]')
        return document.querySelector('[data-image-preview-position]')?.textContent.startsWith(index + ' /') && window.viewerFrames.some(frame => frame.painted && frame.src === original.src && frame.box[2] > 0)
      }, index)
      hold.resolve(); hold = Promise.withResolvers()
      await waitFor(size => { const image = document.querySelector('[data-preview-original]'); return !document.querySelector('[data-preview-thumbnail]') && image?.naturalWidth === size[0] && image.naturalHeight === size[1] }, [width, height])
      await sleep(100)
      const box = await rounded('[data-preview-original]'), seen = await frames()
      assert(box[3] > box[2], 'the original stands: ' + box)
      for (const frame of seen) assert.deepEqual(frame.box, box, JSON.stringify(seen))
      return seen.some(frame => frame.thumbnail)
    }
    hold = Promise.withResolvers()
    await watch(); await page.click(tile(1)); await settled(1, [400, 5000])
    let shownFirst
    for (const [index, size] of [[2, [640, 1280]], [3, [600, 3200]]]) { await watch(); await page.keyboard.press('ArrowRight'); shownFirst = await settled(index, size) }
    // Nothing before asked for the original of the last one, so it was held back.
    if (!old) assert(shownFirst, 'the thumbnail is there first')
    hold.resolve(); hold = null
    await close()
  }

  // A narrower row folds the thumbnail away; its viewer stays, with its place and zoom.
  await reopen('done')
  await ui.resize(740, 844); await sleep(400)
  const visible = await page.$$eval('[data-image-strip] .foxwarm-image-item', items => items.length)
  await page.click(tile(visible)); await waitFor(() => document.querySelector('[data-image-preview-position]'))
  assert.equal(await position(), `${visible} / ${first.length}`)
  await waitFor(() => !document.querySelector('[data-preview-control="size"]').disabled)
  await page.click('[data-preview-control="size"]')
  const source = await shown()
  await ui.resize(320, 844); await sleep(500)
  assert(await page.$$eval('[data-image-strip] .foxwarm-image-item', items => items.length) < visible)
  assert.equal(await position(), `${visible} / ${first.length}`); assert.equal(await shown(), source)
  assert(await page.$('.image-preview-stage[data-actual-size]'), 'the zoom stays')
  await close()

  // The card that shows the thumbnail opens under the viewer: the thumbnail goes, the viewer stays.
  await ui.resize(1280, 900); await reopen('done', 'detailed')
  const cards = await page.$$eval('[data-image-strip]', strips => strips.length)
  await page.click('[data-image-strip] .foxwarm-image-item'); await waitFor(() => document.querySelector('[data-image-preview-position]'))
  const place = await position()
  await page.evaluate(() => document.querySelector('[data-image-strip]').closest('.foxwarm-tool-card').querySelector('[aria-expanded="false"]').click())
  await waitFor(count => document.querySelectorAll('[data-image-strip]').length === count - 1, cards)
  assert.equal(await position(), place)
  await page.keyboard.press('ArrowRight'); await waitFor(text => document.querySelector('[data-image-preview-position]').textContent !== text, place)
  await close()

  // A running turn: another image arrives while the viewer is open from "+N".
  await start('live', 'Look slowly')
  await until(async () => JSON.stringify((await history('live')).messages).split('[Image loaded').length > first.length, 'live images', 30000)
  await ui.resize(390, 844); await reopen('live')
  await page.click('[data-image-strip-more]'); await waitFor(() => document.querySelector('[data-image-preview-position]'))
  const hidden = (await position()).split(' / ')
  assert.equal(hidden[1], String(first.length))
  const current = await shown()
  gate('more').resolve()
  await waitFor(count => document.querySelector('[data-image-preview-position]')?.textContent.endsWith('/ ' + count), first.length + 1)
  assert.equal(await position(), `${hidden[0]} / ${first.length + 1}`); assert.equal(await shown(), current)
  // The turn ends, and the viewer still switches.
  gate('end').resolve()
  await until(async () => JSON.stringify((await history('live')).messages.slice(-1)).includes('ALL-SEEN'), 'live turn ends', 30000); await sleep(500)
  assert.equal(await position(), `${hidden[0]} / ${first.length + 1}`)
  await page.click('[data-preview-control="next"]')
  await waitFor(text => document.querySelector('[data-image-preview-position]').textContent.startsWith(text), `${Number(hidden[0]) + 1} /`)
  await close()

  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ engine: process.env.FOXWARM_E2E_ENGINE || 'chromium', result: 'The image menu takes originals, and the viewer keeps its image and place.' }))
} catch (error) {
  failed = true
  console.error(failures.join('\n') + '\nMain output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  for (const name of ['more', 'end']) gate(name).resolve()
  await ui?.browser.close().catch(() => {})
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
