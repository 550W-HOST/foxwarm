// Audio in a real Main and browser: a WAV attached in the composer reaches a fake Responses
// provider as `input_audio`, a `read` of a WAV returns it in the tool result, both render as
// audio cards that play through the authenticated blob route, light and dark, and the
// composer says when the current model can't hear audio.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

// Optional evidence directory for screenshots.
const shots = screenshotDir(import.meta.url)
const theme = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
const fixture = await createHostFixture('audio', {
  onPage: page => page.evaluateOnNewDocument(light => {
    if (!localStorage.getItem('foxwarm_timeline_view_v1')) localStorage.setItem('foxwarm_timeline_view_v1', 'detailed')
    if (!localStorage.getItem('foxwarm_theme_selection_v3')) localStorage.setItem('foxwarm_theme_selection_v3', light)
  }, theme('light')),
})

// 8-bit mono PCM WAV with a soft 440 Hz tone.
function wav(seconds, rate = 8000) {
  const samples = Math.floor(seconds * rate)
  const bytes = Buffer.alloc(44 + samples)
  bytes.write('RIFF', 0); bytes.writeUInt32LE(36 + samples, 4); bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate, 28); bytes.writeUInt16LE(1, 32); bytes.writeUInt16LE(8, 34)
  bytes.write('data', 36); bytes.writeUInt32LE(samples, 40)
  for (let index = 0; index < samples; index++) bytes[44 + index] = Math.round(128 + 40 * Math.sin(2 * Math.PI * 440 * index / rate))
  return bytes
}
const memo = wav(1.5), tone = wav(4)
const failures = [], requests = []
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw); requests.push(body)
    const answered = body.input.some(row => row.type === 'function_call_output' && row.call_id === 'audio-read')
    const output = answered
      ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'AUDIO-DONE' }] }]
      : [call('audio-read', 'read', { filePath: 'tone.wav' })]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
const models = audioInput => JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: [{ id: 'wire', audioInput }] } } }, null, 2) + '\n'
await writeFile(fixture.modelPath, models(true))
await writeFile(join(fixture.work, 'tone.wav'), tone)

const cards = page => page.evaluate(() => [...document.querySelectorAll('[data-chat-timeline="committed"] [data-audio-card]')].map(card => ({
  inTool: !!card.closest('.foxwarm-tool-card'),
  name: card.querySelector('.foxwarm-audio-card-name')?.textContent,
  duration: card.querySelector('.foxwarm-audio-card-duration')?.textContent,
  number: card.querySelector('.foxwarm-audio-card-number')?.textContent || null,
  preload: card.querySelector('audio')?.getAttribute('preload'),
  controls: card.querySelector('audio')?.hasAttribute('controls'),
  src: card.querySelector('audio')?.getAttribute('src'),
  download: !!card.querySelector('.foxwarm-audio-card-download'),
})))
// The player loads the clip through its route and reports the clip's real duration.
const playable = (page, inTool) => page.evaluate(async inTool => {
  const card = [...document.querySelectorAll('[data-chat-timeline="committed"] [data-audio-card]')].find(item => !!item.closest('.foxwarm-tool-card') === inTool)
  const audio = card.querySelector('audio')
  audio.preload = 'metadata'
  const loaded = new Promise((resolve, reject) => { audio.onloadedmetadata = () => resolve(audio.duration); audio.onerror = () => reject(new Error('audio error ' + audio.error?.code)) })
  audio.load()
  return await loaded
}, inTool)
const toolCard = async page => {
  for (const handle of await page.$$('[data-chat-timeline="committed"] .foxwarm-tool-card')) {
    if (await handle.evaluate(card => card.querySelector('.foxwarm-tool-tag')?.textContent?.trim() === 'read')) return handle
  }
  throw new Error('No read card')
}
async function clip(page, name, elements) {
  if (!shots) return
  await page.mouse.move(0, 0); await sleep(150)
  const boxes = []
  for (const element of elements) boxes.push(await element.boundingBox())
  const top = Math.min(...boxes.map(box => box.y)) - 10, bottom = Math.max(...boxes.map(box => box.y + box.height)) + 10
  const left = Math.min(...boxes.map(box => box.x)) - 10, right = Math.max(...boxes.map(box => box.x + box.width)) + 10
  await page.screenshot({ path: join(shots, name + '.png'), clip: { x: Math.max(0, left), y: Math.max(0, top), width: right - Math.max(0, left), height: bottom - Math.max(0, top) } })
}
async function checkTimeline(page, mode) {
  await until(async () => (await cards(page)).length === 1 + (await page.$('.foxwarm-tool-card .foxwarm-tool-expanded-content') ? 1 : 0), mode + ' user audio card')
  const [user] = await cards(page)
  assert.equal(user.inTool, false)
  assert.equal(user.name, 'memo.wav')
  assert.equal(user.duration, '0:01')
  assert.equal(user.number, '1')
  assert.equal(user.preload, 'none'); assert.equal(user.controls, true); assert.equal(user.download, true)
  assert.match(user.src, /\/api\/(sessions\/[^/]+\/)?blobs\/[a-f0-9]{64}\.wav/)
  assert(Math.abs(await playable(page, false) - 1.5) < 0.05, 'user clip plays through its route')
  // Collapsed, the read card marks its clip; expanded, it shows the card.
  const read = await toolCard(page)
  assert.equal(await read.evaluate(card => card.querySelector('[data-tool-audio-indicator]')?.getAttribute('data-tool-audio-indicator')), '1')
  await read.evaluate(card => card.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await (await read.$('.foxwarm-tool-header-toggle')).click()
  await until(async () => (await cards(page)).some(card => card.inTool), mode + ' tool audio card')
  await sleep(450)
  const inTool = (await cards(page)).find(card => card.inTool)
  assert.equal(inTool.name, 'tone.wav'); assert.equal(inTool.duration, '0:04'); assert.equal(inTool.number, null)
  assert(Math.abs(await playable(page, true) - 4) < 0.05, 'tool clip plays through its route')
  const userCard = await page.$('[data-chat-timeline="committed"] .foxwarm-history-audio')
  const userRow = await userCard.evaluateHandle(element => element.closest('[data-search-row]'))
  await userRow.evaluate(element => element.scrollIntoView({ block: 'start', behavior: 'instant' }))
  await clip(page, `audio-timeline-${mode}`, [userRow, await toolCard(page)])
  await (await (await toolCard(page)).$('.foxwarm-tool-header-toggle')).click(); await sleep(450)
}

let failed = false
try {
  if (shots) await mkdir(shots, { recursive: true })
  await fixture.start()
  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'audio' })
  assert.equal(created.status, 200)
  const sessionId = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(sessionId)
  const page = await fixture.openApp()
  await page.setViewport({ width: 1100, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await page.waitForSelector('[data-chat-timeline="committed"]')

  // Composer: the attached clip is an audio tile; this model hears audio, so there is no hint.
  const memoPath = join(fixture.root, 'memo.wav'); await writeFile(memoPath, memo)
  await (await page.$('[data-composer-file-input]')).uploadFile(memoPath)
  await page.waitForSelector('[data-attachment-preview-ref][data-attachment-audio]')
  assert.equal(await page.$('[data-audio-input-hint]'), null)
  if (shots) await clip(page, 'audio-composer-light', [await page.$('.composer-attachment-grid')])
  await page.click('button[data-composer-action="send"]')
  await until(async () => {
    const history = (await fixture.api('GET', route + '/history')).body
    return !history.session?.busy && JSON.stringify(history.messages).includes('AUDIO-DONE') && history
  }, 'audio turn')

  // The provider heard the attachment after its label, and the read clip inside its tool result.
  assert.equal(requests.length, 2)
  const userBlocks = requests[0].input.filter(item => item.role === 'user').flatMap(item => item.content)
  const heard = userBlocks.findIndex(block => block.type === 'input_audio')
  assert(heard > 0, JSON.stringify(userBlocks).slice(0, 2000))
  assert.equal(userBlocks[heard].audio_url, 'data:audio/wav;base64,' + memo.toString('base64'))
  assert.match(userBlocks[heard - 1].text, /^\[AUDIO: id="audio_[0-9a-f-]+", duration=0:01, name="[^"]*memo\.wav"\]$/)
  const output = requests[1].input.find(item => item.type === 'function_call_output' && item.call_id === 'audio-read').output
  assert.equal(output.at(-1).type, 'input_audio')
  assert.equal(output.at(-1).audio_url, 'data:audio/wav;base64,' + tone.toString('base64'))
  assert.equal(output.at(-2).text, '[AUDIO: id="audio-read#a1", duration=0:04, name="tone.wav"]')
  // Neither history nor the browser's copy carries the bytes.
  const historyText = JSON.stringify((await fixture.api('GET', route + '/history')).body)
  assert(!historyText.includes(memo.toString('base64').slice(0, 40)), 'history carries no audio bytes')

  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('AUDIO-DONE'))
  await checkTimeline(page, 'light')

  // Reloaded history, dark.
  await page.evaluate(selection => localStorage.setItem('foxwarm_theme_selection_v3', selection), theme('dark'))
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true)
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('AUDIO-DONE'))
  await checkTimeline(page, 'dark')

  // Two 11-minute clips pass the 20-minute request budget: the older clips get their omission
  // marker, and the open page shows it without a reload.
  const sendClip = async name => {
    const clipPath = join(fixture.root, name); await writeFile(clipPath, wav(11 * 60, 4000))
    const before = requests.length
    await (await page.$('[data-composer-file-input]')).uploadFile(clipPath)
    await page.waitForSelector('[data-attachment-preview-ref][data-attachment-audio]')
    await page.click('button[data-composer-action="send"]')
    await until(async () => requests.length > before && !(await fixture.api('GET', route + '/history')).body.session?.busy, name + ' turn')
  }
  await sendClip('first-long.wav')
  assert.equal(await page.$('[data-chat-timeline="committed"] [data-audio-omitted]'), null)
  await sendClip('second-long.wav')
  const omitted = () => page.evaluate(() => [...document.querySelectorAll('[data-chat-timeline="committed"] [data-audio-card]')]
    .filter(card => card.querySelector('[data-audio-omitted]')).map(card => card.querySelector('.foxwarm-audio-card-name')?.textContent))
  await until(async () => (await omitted()).includes('first-long.wav') && (await omitted()).includes('memo.wav'), 'omission marker on the open page')
  assert(!(await omitted()).includes('second-long.wav'))

  // A model without audio input: the composer says the clip won't reach it.
  await fixture.save(models(false))
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await page.waitForSelector('[data-chat-timeline="committed"]')
  await (await page.$('[data-composer-file-input]')).uploadFile(memoPath)
  await page.waitForSelector('[data-audio-input-hint]')
  assert.match(await page.$eval('[data-audio-input-hint]', element => element.textContent), /does not support audio input/)
  if (shots) {
    const form = await page.$('.foxwarm-chat-composer-form')
    await clip(page, 'audio-composer-hint-dark', [form])
  }

  // The same numbered references appear in history after a language change, including on mounted rows.
  const reference = '[data-chat-timeline="committed"] [data-attachment-ref-marker][title="memo.wav"]'
  const chip = locale => catalog('composer', locale).then(({ text }) => text('composer.attachment.chip', { number: 1 }))
  assert.equal(await page.$eval(reference, button => button.textContent), await chip('en'))
  await page.evaluate(() => {
    localStorage.setItem('foxwarm_locale_v1', 'zh-CN')
    window.dispatchEvent(new StorageEvent('storage', { key: 'foxwarm_locale_v1' }))
  })
  await page.waitForFunction((selector, expected) => document.querySelector(selector)?.textContent === expected,
    {}, reference, await chip('zh-CN'))
  const timeline = await catalog('timeline', 'zh-CN')
  assert.equal(await page.$eval(reference, button => button.getAttribute('aria-label')),
    timeline.text('timeline.attachments.reference', { number: 1, name: 'memo.wav' }))
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'Composer audio reaches the provider as input_audio, read audio returns in its tool result, and both play from audio cards, light and dark; budget markers reach the open page.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  model.close()
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
}
