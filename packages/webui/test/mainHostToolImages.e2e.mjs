// Tool result images in real Chat tool cards: a ToolScript run with a nested call that returns
// images, a read of an image file and a read without images, observed in the live turn and
// after a reload, in Detailed and Conversation views.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

// Optional evidence directory for card screenshots.
const shots = screenshotDir(import.meta.url)
const theme = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
const fixture = await createHostFixture('tool-images', {
  onPage: page => page.evaluateOnNewDocument(light => {
    if (!localStorage.getItem('foxwarm_timeline_view_v1')) localStorage.setItem('foxwarm_timeline_view_v1', 'detailed')
    if (!localStorage.getItem('foxwarm_theme_selection_v3')) localStorage.setItem('foxwarm_theme_selection_v3', light)
  }, theme('light')),
})
const png = (width, height, background) => sharp({ create: { width, height, channels: 3, background } }).png().toBuffer()
const [orange, teal, file] = await Promise.all([png(96, 64, '#f97316'), png(64, 96, '#0d9488'), png(80, 48, '#6366f1')])
const failures = []
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const script = 'note = call_tool("read", {"filePath": "note.txt"})\nreturn {"note": "rendered", "inlineDataItems": [{"mimeType": "image/png", "data": args["a"]}, {"mimeType": "image/png", "data": args["b"]}]}'
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    const answered = body.input.some(row => row.type === 'function_call_output' && row.call_id === 'images-script')
    const output = answered
      ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'TOOL-IMAGES-DONE' }] }]
      : [
          call('images-script', 'run_script', { summary: 'Render two charts', code: script, args: { a: orange.toString('base64'), b: teal.toString('base64') } }),
          call('images-read', 'read', { filePath: 'pic.png' }),
          call('images-text', 'read', { filePath: 'note.txt' }),
        ]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
await writeFile(join(fixture.work, 'pic.png'), file)
await writeFile(join(fixture.work, 'note.txt'), 'plain text note\n')

// The card of each call, located by its tag and call summary.
const cards = page => page.evaluate(() => [...document.querySelectorAll('[data-chat-timeline="committed"] .foxwarm-tool-card')].map(card => {
  const strip = card.querySelector('[data-image-strip]')
  return {
    tag: card.querySelector('.foxwarm-tool-tag')?.textContent?.trim(),
    summary: card.querySelector('.foxwarm-tool-call-summary, .foxwarm-tool-call-args')?.textContent || '',
    expanded: !!card.querySelector('.foxwarm-tool-expanded-content'),
    // Tags besides the card's own: the ToolScript sub-call tags.
    subCallTags: card.querySelectorAll('[data-tool-tag-tone]').length - 1,
    indicator: !!card.querySelector('[data-tool-image-indicator]'),
    strip: strip && { count: strip.getAttribute('data-image-strip'), label: strip.getAttribute('aria-label'), height: strip.getBoundingClientRect().height },
    headerHeight: card.querySelector('.foxwarm-tool-header-toggle')?.getBoundingClientRect().height,
    images: [...card.querySelectorAll('.foxwarm-image-item img')].map(image => ({ width: image.naturalWidth, height: image.naturalHeight })),
  }
}))
const find = (list, tag, text) => {
  const found = list.filter(card => card.tag === tag && [].concat(text).some(part => card.summary.includes(part)))
  assert.equal(found.length, 1, `${tag} ${text}: ${JSON.stringify(list)}`)
  return found[0]
}
// Detailed headers show the script source; Conversation headers show its purpose.
const SCRIPT = ['inlineDataItems', 'Render two charts']
const cardHandle = async (page, tag, text) => {
  for (const handle of await page.$$('[data-chat-timeline="committed"] .foxwarm-tool-card')) {
    const match = await handle.evaluate((card, tag, text) => card.querySelector('.foxwarm-tool-tag')?.textContent?.trim() === tag
      && [].concat(text).some(part => (card.querySelector('.foxwarm-tool-call-summary, .foxwarm-tool-call-args')?.textContent || '').includes(part)), tag, text)
    if (match) return handle
  }
  throw new Error('No card ' + tag + ' ' + text)
}
// A real click on the card's header row: it expands a collapsed card and collapses an expanded one.
async function clickHeader(page, tag, text) {
  const card = await cardHandle(page, tag, text)
  await card.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await sleep(100)
  const toggle = await card.$('.foxwarm-tool-header-toggle')
  if (process.env.TOOLIMG_DEBUG) console.error('DEBUG', tag, text, await toggle.evaluate(element => { const box = element.getBoundingClientRect(); const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2); return JSON.stringify({ box, scroll: [scrollX, scrollY], hit: hit?.outerHTML.slice(0, 300), inside: element.contains(hit) }) }))
  await toggle.click()
}
const imagesLoaded = page => page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-image-item img')].every(image => image.complete && image.naturalWidth > 0))
// Cards animate their height when toggled; let it settle before measuring or clicking a neighbour.
const settle = () => sleep(450)

// Collapsed: a row of thumbnails below the header, which keeps its height and has no count.
function assertCollapsed(list, conversation) {
  const scriptCard = find(list, 'run_script', SCRIPT)
  const imageRead = find(list, 'read', 'pic.png')
  const textRead = find(list, 'read', 'note.txt')
  for (const card of [scriptCard, imageRead, textRead]) assert.equal(card.expanded, false)
  // Conversation's collapsed cards show only the call header.
  assert(conversation ? scriptCard.subCallTags === 0 : scriptCard.subCallTags >= 1, 'collapsed ToolScript card keeps its sub-call tags')
  assert.equal(scriptCard.strip?.count, '2'); assert.equal(imageRead.strip?.count, '1')
  for (const card of [scriptCard, imageRead, textRead]) assert.equal(card.indicator, false)
  for (const { strip } of [scriptCard, imageRead]) { assert.match(strip.label, /\d/); assert.equal(strip.height, 64) }
  assert.equal(textRead.strip, null)
  assert.equal(scriptCard.images.length, 2); assert.equal(imageRead.images.length, 1)
  for (const card of [scriptCard, imageRead]) {
    assert(Math.abs(card.headerHeight - textRead.headerHeight) < 0.5, `header height ${card.headerHeight} vs ${textRead.headerHeight}`)
  }
}

async function screenshot(page, name, tags) {
  if (!shots) return
  await page.mouse.move(0, 0)
  await (await cardHandle(page, ...tags[0])).evaluate(element => element.scrollIntoView({ block: 'start', behavior: 'instant' }))
  await sleep(100)
  const boxes = []
  for (const [tag, text] of tags) boxes.push(await (await cardHandle(page, tag, text)).boundingBox())
  const top = Math.min(...boxes.map(box => box.y)) - 8, bottom = Math.max(...boxes.map(box => box.y + box.height)) + 8
  const left = Math.min(...boxes.map(box => box.x)) - 8, right = Math.max(...boxes.map(box => box.x + box.width)) + 8
  await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false, clip: { x: Math.max(0, left), y: Math.max(0, top), width: right - Math.max(0, left), height: bottom - Math.max(0, top) } })
}

async function checkCards(page, mode) {
  await until(async () => (await cards(page)).filter(card => card.tag === 'run_script' || card.tag === 'read').length === 3, mode + ' tool cards')
  const all = [['run_script', SCRIPT], ['read', 'pic.png'], ['read', 'note.txt']]
  assertCollapsed(await cards(page), mode.startsWith('conversation'))
  await screenshot(page, `collapsed-${mode}`, all)
  // Expanded ToolScript card: its sub-calls, its result text and both returned images.
  await clickHeader(page, 'run_script', SCRIPT)
  await until(async () => find(await cards(page), 'run_script', SCRIPT).expanded, mode + ' ToolScript images')
  await imagesLoaded(page); await settle()
  let scriptCard = find(await cards(page), 'run_script', SCRIPT)
  assert.deepEqual(scriptCard.images, [{ width: 96, height: 64 }, { width: 64, height: 96 }])
  assert.equal(scriptCard.strip, null, 'an open card shows each image once')
  assert(await (await cardHandle(page, 'run_script', SCRIPT)).$('.foxwarm-tool-expanded-content [data-tool-tag-tone]'), 'expanded ToolScript card lists its sub-calls')
  await screenshot(page, `run_script-expanded-${mode}`, [['run_script', SCRIPT]])
  if (mode.startsWith('conversation')) {
    // The gallery includes the next tool's image even with that card still folded.
    await page.$eval('[data-activity-details] .foxwarm-image-item img', image => image.click())
    await page.waitForSelector('[data-image-preview-position]')
    assert.equal(await page.$eval('[data-image-preview-position]', el => el.textContent), '1 / 3')
    // Holding the picture offers iOS's Save to Photos only while it fits; enlarged, a finger pans.
    const held = saves => page.waitForFunction(saves => document.querySelector('[data-preview-original]')?.hasAttribute('data-hold-to-save') === saves, {}, saves)
    await held(true)
    await page.click('[data-preview-control="size"]'); await held(false)
    await page.click('[data-preview-control="size"]'); await held(true)
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction(() => document.querySelector('[data-image-preview-position]')?.textContent === '3 / 3')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-image-preview]', { hidden: true })
  }
  await clickHeader(page, 'run_script', SCRIPT)
  await until(async () => !find(await cards(page), 'run_script', SCRIPT).expanded, mode + ' ToolScript collapse'); await settle()
  // Expanded read card: its image.
  await clickHeader(page, 'read', 'pic.png')
  await until(async () => find(await cards(page), 'read', 'pic.png').expanded, mode + ' read image')
  await imagesLoaded(page); await settle()
  assert.deepEqual(find(await cards(page), 'read', 'pic.png').images, [{ width: 80, height: 48 }])
  await screenshot(page, `read-expanded-${mode}`, [['read', 'pic.png']])
  await clickHeader(page, 'read', 'pic.png')
  await until(async () => !find(await cards(page), 'read', 'pic.png').expanded, mode + ' read collapse'); await settle()
  assertCollapsed(await cards(page), mode.startsWith('conversation'))
}

let failed = false
try {
  if (shots) await mkdir(shots, { recursive: true })
  await fixture.start()
  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'tool-images' })
  assert.equal(created.status, 200)
  const sessionId = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(sessionId)
  const page = await fixture.openApp()
  await page.setViewport({ width: 1100, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await page.waitForSelector('[data-chat-timeline="committed"]')

  // Live turn: the page is already showing the Session when the calls complete.
  assert((await fixture.api('POST', route + '/message', { text: 'Show me the charts.' })).status < 300)
  await until(async () => {
    const history = (await fixture.api('GET', route + '/history')).body
    return !history.session?.busy && JSON.stringify(history.messages).includes('TOOL-IMAGES-DONE') && history
  }, 'tool image turn')
  const parts = (await fixture.api('GET', route + '/history')).body.messages.flatMap(row => row.parts || [])
  const scriptResponse = parts.find(part => part.functionResponse?.tool_use_id === 'images-script')?.functionResponse
  assert(scriptResponse?.__meta?.toolScriptSubCalls?.length >= 1, JSON.stringify(scriptResponse))
  assert.equal(parts.filter(part => part.toolUseId === 'images-script' && part.inlineDataRef).length, 2)
  assert.equal(parts.filter(part => part.toolUseId === 'images-read' && part.inlineDataRef).length, 1)
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('TOOL-IMAGES-DONE'))
  await checkCards(page, 'live-light')

  // Reloaded history, dark.
  await page.evaluate(selection => localStorage.setItem('foxwarm_theme_selection_v3', selection), theme('dark'))
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true)
  await checkCards(page, 'reload-dark')

  // Conversation: the calls fold into the turn's activity; opened, the cards show their thumbnails.
  await page.evaluate(() => localStorage.setItem('foxwarm_timeline_view_v1', 'conversation'))
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('TOOL-IMAGES-DONE'))
  await sleep(200)
  const opener = await page.$('[data-chat-timeline="committed"] [data-activity-toggle], [data-chat-timeline="committed"] button[aria-expanded="false"]')
  if (opener && (await cards(page)).length === 0) await opener.click()
  await checkCards(page, 'conversation-dark')

  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'ToolScript and read image results show once, as thumbnails when collapsed, live and reloaded, Detailed and Conversation.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
