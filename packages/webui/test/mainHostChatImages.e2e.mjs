// Images the model saw, shown without opening anything: a run of screenshots, extreme shapes, an
// animation and a damaged file, in all three views on a real Main. Covers the fixed row height
// before, during and after loading, "+N", thumbnails instead of originals, the viewer's
// placeholder, and a reader whose place holds while more screenshots arrive.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { access, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const SHOTS = 30
const fixture = await createHostFixture('chat-images')
// Noise doesn't compress below the size at which an original is its own thumbnail.
const picture = (width, height) => sharp({ create: { width, height, channels: 3, background: '#000', noise: { type: 'gaussian', mean: 150, sigma: 40 } } })
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const say = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
const shapes = ['long.png', 'wide.png', 'moving.gif', 'broken.png', 'icon.png']
const turns = {
  'Look at the shapes': steps => steps ? say('SHAPES-DONE') : shapes.map((file, index) => call('shape-' + index, 'read', { filePath: file })),
  'Take the screenshots': steps => steps < SHOTS ? call('shot-' + steps, 'read', { filePath: `shot-${steps}.png` }) : say('SHOTS-DONE'),
  'Look again': steps => steps < 6 ? call('again-' + steps, 'read', { filePath: `shot-${steps}.png` }) : say('AGAIN-DONE'),
}
const failures = []
// How often each request after the damaged image was read says that it is damaged.
const damageNotes = []
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const { input } = JSON.parse(raw)
    if (raw.includes('[Image loaded: broken.png]')) damageNotes.push(raw.split('its data is damaged or incomplete').length - 1)
    const asks = row => row.role === 'user' && Object.keys(turns).find(text => JSON.stringify(row).includes(text))
    const start = input.findLastIndex(asks)
    const output = [turns[asks(input[start])](input.slice(start).filter(row => row.type === 'function_call').length)].flat()
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
const save = (name, image) => image.toFile(join(fixture.work, name))
await Promise.all([
  ...Array.from({ length: SHOTS }, (_, index) => save(`shot-${index}.png`, picture(800, 500 + index).png())),
  save('long.png', picture(400, 5000).png()), save('wide.png', picture(5000, 400).png()), save('icon.png', picture(24, 24).png()),
  save('moving.gif', sharp([await picture(320, 240).png().toBuffer(), await picture(320, 240).png().toBuffer()], { join: { animated: true } }).gif({ delay: [200, 200] })),
])
// Too large to be sent as it is, so its damage shows while the request is prepared.
await writeFile(join(fixture.work, 'broken.png'), (await picture(800, 500).png().toBuffer()).subarray(0, 300_000))

let failed = false
try {
  await fixture.start()
  const sessionId = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'images' })).body.sessionId
  const route = '/api/sessions/' + encodeURIComponent(sessionId)
  const ask = async (text, done) => {
    assert((await fixture.api('POST', route + '/message', { text })).status < 300)
    await until(async () => {
      const { session, messages } = (await fixture.api('GET', route + '/history')).body
      return !session?.busy && JSON.stringify(messages.slice(-1)).includes(done)
    }, text, 60000)
  }
  await ask('Look at the shapes', 'SHAPES-DONE')
  await ask('Take the screenshots', 'SHOTS-DONE')
  // The turn went on without the damaged image, and so did the next one.
  assert(damageNotes.length > 2 && damageNotes.every(count => count === 1), 'notes ' + damageNotes)

  const page = await fixture.openApp()
  await page.setViewport({ width: 1280, height: 900 })
  // Every blob request, and gates that hold thumbnails or originals back.
  const blobs = []
  let holdThumbnails = false, holdOriginals = false
  let held = []
  await page.setRequestInterception(true)
  page.on('request', request => {
    const url = new URL(request.url())
    if (!url.pathname.includes('/blobs/')) return void request.continue()
    const thumbnail = url.searchParams.has('thumb')
    blobs.push({ id: url.pathname.split('/').at(-1), thumbnail })
    if (thumbnail ? holdThumbnails : holdOriginals) held.push(request)
    else void request.continue()
  })
  const release = () => { holdThumbnails = holdOriginals = false; for (const request of held.splice(0)) void request.continue() }
  const open = async view => {
    await page.evaluate(view => localStorage.setItem('foxwarm_timeline_view_v1', view), view)
    await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
    await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('SHOTS-DONE') && document.querySelector('[data-image-strip]'))
    await sleep(500)
  }
  const layout = () => page.evaluate(() => {
    const timeline = document.querySelector('[data-chat-timeline="committed"]')
    return { height: timeline.getBoundingClientRect().height, strips: [...timeline.querySelectorAll('[data-image-strip]')].map(strip => ({ count: Number(strip.dataset.imageStrip), top: strip.getBoundingClientRect().top, height: strip.getBoundingClientRect().height })) }
  })
  const settledImages = () => page.waitForFunction(() => [...document.querySelectorAll('[data-image-strip] img')].every(image => {
    const box = image.getBoundingClientRect()
    return box.bottom < 0 || box.top > innerHeight || image.complete && image.naturalWidth > 0
  }))
  const position = () => page.$eval('[data-image-preview-position]', element => element.textContent)

  for (const view of ['detailed', 'grouped', 'conversation']) {
    // The row is as tall without its images as with them.
    holdThumbnails = true
    await open(view)
    const before = await layout()
    assert(held.length > 0, view + ' asks for thumbnails')
    release(); await settledImages(); await sleep(200)
    assert.deepEqual(await layout(), before, view + ' keeps its layout while images load')
    for (const strip of before.strips) assert.equal(strip.height, view === 'detailed' ? 64 : 96)
    if (view !== 'detailed') assert.deepEqual(before.strips.map(strip => strip.count), [shapes.length, SHOTS])
    assert.equal(await page.$('[data-tool-image-indicator]'), null)
  }
  assert.deepEqual(blobs.filter(blob => !blob.thumbnail), [], 'no original loads before the viewer opens')

  // Conversation: the shapes. Tall and wide ones fill their tile, the damaged one says so.
  const tiles = await page.evaluate(() => [...document.querySelector('[data-image-strip="5"]').querySelectorAll('.foxwarm-image-item')].map(tile => ({
    failed: tile.hasAttribute('data-image-failed'), text: tile.textContent.trim(), width: Math.round(tile.getBoundingClientRect().width), height: tile.getBoundingClientRect().height, cut: !!tile.querySelector('.object-cover'), natural: tile.querySelector('img')?.naturalWidth,
  })))
  assert.deepEqual(tiles.map(tile => [tile.width, tile.cut, tile.failed]), [[64, true, false], [288, true, false], [128, false, false], [72, false, true], [44, false, false]])
  assert(tiles.every(tile => tile.height === 96)); assert.equal(tiles[3].text, 'Unavailable'); assert.equal(tiles[4].natural, 24)

  // "+N" starts at the first image that isn't shown; the order is the viewer's.
  const strip = await page.$(`[data-image-strip="${SHOTS}"]`)
  const shown = await strip.$$eval('.foxwarm-image-item', items => items.length)
  const more = await strip.$('[data-image-strip-more]')
  assert.equal(await more.evaluate(element => element.textContent), '+' + (SHOTS - shown))
  holdOriginals = true
  await more.click(); await page.waitForSelector('[data-image-preview-position]')
  assert.equal(await position(), `${shapes.length + shown + 1} / ${shapes.length + SHOTS}`)
  // Until the original arrives its thumbnail stands in, in the same place and size.
  const box = selector => page.$eval(selector, element => { const { x, y, width, height } = element.getBoundingClientRect(); return [x, y, width, height].map(Math.round) })
  await page.waitForFunction(() => document.querySelector('[data-preview-thumbnail]')?.naturalWidth > 0)
  const placeholder = await box('[data-preview-thumbnail]')
  release(); await page.waitForFunction(() => !document.querySelector('[data-preview-thumbnail]') && document.querySelector('[data-preview-original]')?.naturalWidth === 800)
  assert.deepEqual(await box('[data-preview-original]'), placeholder)
  assert.equal(await page.$eval('[data-preview-original]', image => getComputedStyle(image).opacity), '1')
  await page.keyboard.press('ArrowLeft')
  await page.waitForFunction(text => document.querySelector('[data-image-preview-position]').textContent.startsWith(text + ' '), {}, String(shapes.length + shown))
  await page.keyboard.press('Escape'); await page.waitForSelector('[data-image-preview]', { hidden: true })
  assert.equal(await page.$('[data-activity-details]'), null, 'the viewer leaves the activity folded')
  // Each original belongs to a viewed image.
  assert(new Set(blobs.filter(blob => !blob.thumbnail).map(blob => blob.id)).size <= 2)

  // Disposable cache: without it the same history shows the same images.
  const cache = join(fixture.data, 'state/image-thumbnail-cache')
  assert((await readdir(cache, { recursive: true })).some(name => name.endsWith('.webp')))
  await rm(cache, { recursive: true })
  await page.evaluate(() => fetch(document.querySelector('[data-image-strip] img').src, { cache: 'reload' }).then(response => { if (!response.ok) throw new Error(String(response.status)) }))
  await access(cache)

  // A reader away from the end keeps the place while more screenshots arrive.
  await page.evaluate(() => { const bubble = [...document.querySelectorAll('.foxwarm-user-message-bubble')].find(element => element.textContent.includes('Look at the shapes')); bubble.scrollIntoView({ block: 'start', behavior: 'instant' }) })
  await page.setViewport({ width: 1280, height: 420 }); await page.mouse.move(700, 200); await page.mouse.wheel({ deltaY: -2000 }); await sleep(500)
  await page.evaluate(() => {
    const target = document.querySelector('[data-image-strip="5"]')
    window.places = new Set()
    const tick = () => { window.places.add(Math.round(target.getBoundingClientRect().top)); window.sampling = requestAnimationFrame(tick) }
    tick()
  })
  await ask('Look again', 'AGAIN-DONE'); await sleep(500)
  assert.equal(await page.evaluate(() => { cancelAnimationFrame(window.sampling); return window.places.size }), 1, 'the reading place holds')

  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'Viewed images show as fixed-height thumbnail rows in every view; originals load only in the viewer.' }))
} catch (error) {
  failed = true
  console.error(failures.join('\n') + '\nMain output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
