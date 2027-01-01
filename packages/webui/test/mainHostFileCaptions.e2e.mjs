// The caption of a sent file in the Chat, on a real Main: from each way a model can send one
// (ctl with inline and named values, send_file, a script), beside files without a caption, in every
// view, after a reload, and under the title of the image and file viewers. The scripted provider
// also checks that a script's caption is never sent back to the model, not even when it reads the
// run or its own history, and isn't kept for a file sent elsewhere.
//
// FOXWARM_SCREENSHOT_DIR keeps screenshots of desktop and phone, light and dark.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'

const fixture = await createHostFixture('file-captions')
const shots = process.env.FOXWARM_SCREENSHOT_DIR
if (shots) await mkdir(shots, { recursive: true })
const long = ['Survey results, second edition. Please use this one.', '', 'What changed since the first edition:',
  ...Array.from({ length: 24 }, (_, index) => `${index + 1}. Region ${index + 1} was counted again, and its total now includes the late answers.`)].join('\n')
const zip = 'Recount 4/6: the early years and both regions, checked against the printed tables. Please use this version.'
const ctl = (command, values) => ({ name: 'ctl', args: { command, ...(values ? { values } : {}) } })
const calls = [
  ctl('file send chart.png --caption "Visitors per month. The dip in *March* is the closed week."'),
  ctl('file send recount-20261228.zip --caption @note', { note: zip }),
  ctl('file send plain-1.png'),
  ctl('file send notes.txt'),
  { name: 'send_file', args: { filePath: 'survey.png', caption: long } },
  ctl('file send clip.webm --caption "Ten seconds of the entrance, first camera."'),
  ctl('file send plain-2.png'),
]
const script = `
text = "From a " + "script: " + "\\n".join(["first line", "second line"])
return [call_tool("ctl", {"command": "file send tall.png --caption @text", "values": {"text": text}}), call_tool("builtin:send_file", {"filePath": "plain-3.png"})]
`
const scriptCaption = 'From a script: first line\nsecond line'
// The ends of these captions are computed, so nothing the model wrote or a short summary has them.
const quiet = `
text = "\\n".join(["Line " + str(n) + " of the notes." for n in range(80)]) + "\\nEND-" + str(7000 + 391)
call_tool("send_file", {"filePath": "notes.txt", "sessionId": "other", "caption": text.replace("END-", "ELSEWHERE-")})
return call_tool("send_file", {"filePath": "plain-1.png", "caption": text})
`
const failures = [], inputs = [], quietInputs = []
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const { input } = JSON.parse(raw)
    const answer = output => { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n') }
    if (JSON.stringify(input).includes('HELLO')) return answer([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'HELLO-BACK' }] }])
    if (JSON.stringify(input).includes('QUIET')) { quietInputs.push(input); return answer(await quietTurn(input)) }
    inputs.push(input)
    const step = input.filter(row => row.type === 'function_call').length
    const call = (id, { name, args }) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
    const output = step === 0 ? calls.map((item, index) => call('send-' + index, item))
      : step === calls.length ? [call('script', { name: 'run_script', args: { summary: 'Send two files', code: script } })]
        : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ALL-SENT: the charts, the recount and the survey are below.' }] }]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
/** The model sends two files from a script, then reads that run and that message in every way it can. */
async function quietTurn(input) {
  const outputs = input.filter(row => row.type === 'function_call_output')
  const messages = (await fixture.api('GET', '/api/sessions/quiet/history')).body.messages
  const sent = messages.find(message => message.parts.some(part => part.functionResponse?.__meta?.toolScriptSubCalls))
  const run = JSON.stringify(outputs[0] ?? '').match(/tsr_\w+/)?.[0]
  const recall = `history recall msg#${sent?.__meta.seq}`
  const steps = [
    { name: 'run_script', args: { summary: 'Send two files', code: quiet } },
    { name: 'ctl', args: { command: `script get ${run}` } },
    { name: 'ctl', args: { command: recall } },
    { name: 'run_script', args: { summary: 'Read it back', code: `return call_tool("ctl", {"command": "${recall}"})` } },
    { name: 'run_script', args: { summary: 'Read the run', code: `return call_tool("ctl", {"command": "script get ${run}"})` } },
  ]
  const step = steps[outputs.length]
  return step ? [{ type: 'function_call', call_id: 'quiet-' + outputs.length, name: step.name, arguments: JSON.stringify(step.args) }]
    : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'QUIET-DONE' }] }]
}
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
/** A small bar chart: neutral content that reads as a picture in the screenshots. */
const chart = (width, height, hue) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#f7f7f5"/>${
  Array.from({ length: 12 }, (_, i) => { const h = height * (.25 + .5 * Math.abs(Math.sin(i * 1.7 + hue))); return `<rect x="${width * (.06 + i * .075)}" y="${height * .9 - h}" width="${width * .05}" height="${h}" fill="hsl(${hue} 45% 55%)"/>` }).join('')}</svg>`)).png()
await Promise.all([
  chart(1200, 760, 210).toFile(join(fixture.work, 'chart.png')),
  chart(1200, 760, 24).toFile(join(fixture.work, 'survey.png')),
  chart(600, 1500, 150).toFile(join(fixture.work, 'tall.png')),
  ...[1, 2, 3].map(index => chart(900, 600, index * 90).toFile(join(fixture.work, `plain-${index}.png`))),
  writeFile(join(fixture.work, 'recount-20261228.zip'), Buffer.concat([Buffer.from('PK\x05\x06'), Buffer.alloc(18), Buffer.alloc(2_100_000)])),
  writeFile(join(fixture.work, 'notes.txt'), 'Notes without a caption.\n'),
  copyFile(new URL('./fixtures/clip.webm', import.meta.url), join(fixture.work, 'clip.webm')),
])

let failed = false
try {
  await fixture.start()
  await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'files' })
  assert((await fixture.api('POST', '/api/sessions/files/message', { text: 'Please send me everything.' })).status < 300)
  await until(async () => JSON.stringify((await fixture.api('GET', '/api/sessions/files/history')).body.messages.slice(-1)).includes('ALL-SENT'), 'finished turn', 60000)
  // The model has read its own script and the receipts, and nothing else about the caption.
  assert(inputs.length >= 3)
  for (let index = 1; index < inputs.length; index++) assert.deepEqual(inputs[index].slice(0, inputs[index - 1].length), inputs[index - 1], 'each request extends the last')
  assert(!JSON.stringify(inputs).includes('fileCaption')); assert(!JSON.stringify(inputs).includes('From a script: first line'))

  for (const id of ['quiet', 'other']) await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id })
  // A Session someone has written in from the WebUI can be sent files.
  await fixture.api('POST', '/api/sessions/other/message', { text: 'HELLO' })
  await until(async () => JSON.stringify((await fixture.api('GET', '/api/sessions/other/history')).body.messages).includes('HELLO-BACK'), 'the other Session')
  await fixture.api('POST', '/api/sessions/quiet/message', { text: 'QUIET: send the notes.' })
  const quietHistory = async () => JSON.stringify((await fixture.api('GET', '/api/sessions/quiet/history')).body.messages)
  await until(async () => (await quietHistory()).includes('QUIET-DONE'), 'the quiet turn', 60000)
  const read = quietInputs.at(-1).filter(row => row.type === 'function_call_output').map(row => JSON.stringify(row.output))
  assert.equal(read.length, 5)
  assert(read[0].includes('fileDelivery'), 'the script sent both files: ' + read[0])
  assert(read[1].includes('subCalls') && read[3].includes('toolScriptSubCalls') && read[4].includes('subCalls'), 'the reads return the script\'s calls: ' + read.map(text => text.slice(0, 300)).join('\n'))
  read.forEach((text, index) => assert(!text.includes('END-7391') && !text.includes('ELSEWHERE-7391') && !text.includes('fileCaption'), 'result ' + index + ' has the caption'))
  assert((await quietHistory()).includes('END-7391'), 'the timeline has it')
  assert(!(await quietHistory()).includes('ELSEWHERE-7391'), 'a caption for another Session is not kept here')

  const page = await fixture.openApp()
  await page.setViewport({ width: 1440, height: 900 })
  const open = async (view, session = 'files') => {
    await page.evaluate(view => localStorage.setItem('foxwarm_timeline_view_v1', view), view)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => window.foxwarmTest && !document.querySelector('[data-fox-splash]'))
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), session)
    await page.waitForFunction(() => document.querySelectorAll('[data-reply-files] [data-delivery-id]').length === 9)
      .catch(async () => { throw new Error(view + ' shows ' + JSON.stringify(await page.$$eval('[data-delivery-id]', items => items.map(item => [item.dataset.deliveryId, item.textContent.slice(0, 40)]))) + await page.$eval('.foxwarm-chat-root', root => root.innerText.slice(-600))) })
    await page.waitForFunction(() => [...document.querySelectorAll('[data-reply-files] img')].filter(image => { const box = image.getBoundingClientRect(); return box.bottom > 0 && box.top < innerHeight }).every(image => image.complete && image.naturalWidth > 0))
    await sleep(300)
  }
  const tiles = () => page.$$eval('[data-reply-files] [data-delivery-id]', items => items.map(item => {
    const box = item.getBoundingClientRect(), text = item.querySelector('.file-caption-text')
    return { name: item.querySelector('.reply-file-main').title, caption: text?.textContent ?? null, x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height),
      lines: text && Math.round(text.getBoundingClientRect().height / parseFloat(getComputedStyle(text).lineHeight)), more: !!item.querySelector('.file-caption-more') }
  }))
  const names = ['chart.png', 'recount-20261228.zip', 'plain-1.png', 'notes.txt', 'survey.png', 'clip.webm', 'plain-2.png', 'tall.png', 'plain-3.png']
  const captions = ['Visitors per month. The dip in *March* is the closed week.', zip, null, null, long, 'Ten seconds of the entrance, first camera.', null, scriptCaption, null]
  const check = (items, width) => {
    assert.deepEqual(items.map(item => item.name), names); assert.deepEqual(items.map(item => item.caption), captions)
    items.forEach((item, index) => {
      const before = items[index - 1]
      // A caption takes a line of its own; two files without one share theirs.
      if (item.caption || before?.caption) assert(!before || item.y >= before.y + before.height, item.name + ' is on its own line')
      else if (before) assert.equal(item.y, before.y)
      if (item.caption) assert.equal(item.width, Math.min(width, 640))
    })
    assert(items[4].lines === 4 && items[4].more, 'a long caption is cut at four lines')
    assert.deepEqual([items[7].lines, items[7].more], [2, false], 'line breaks are kept')
    assert(items.filter(item => item.caption).every(item => item.height <= 190), JSON.stringify(items))
  }
  const width = () => page.$eval('[data-reply-files]', element => Math.round(element.getBoundingClientRect().width))
  for (const view of ['conversation', 'grouped', 'detailed']) { await open(view); check(await tiles(), await width()) }

  await open('conversation')
  const tile = name => `[data-reply-files] [data-delivery-id]:has(.reply-file-main[title="${name}"])`
  // More and less, with the picture staying where it is.
  await page.click(tile('survey.png') + ' .file-caption-more')
  await page.waitForFunction(selector => document.querySelector(selector + ' .file-caption').hasAttribute('data-expanded'), {}, tile('survey.png'))
  assert((await tiles())[4].lines > 20)
  await sleep(400) // the height animation
  await page.click(tile('survey.png') + ' .file-caption-more')
  assert.equal((await tiles())[4].lines, 4)
  await sleep(400)

  // Opening a long caption at the end of the conversation keeps its beginning in view.
  await page.setViewport({ width: 1440, height: 700 })
  await page.evaluate(() => window.foxwarmTest.switchToSession('quiet'))
  const more = '[data-chat-session-id="quiet"] .file-caption-more'
  await page.waitForSelector(more, { visible: true }); await sleep(600)
  const place = () => page.evaluate(() => {
    const caption = document.querySelector('[data-chat-session-id="quiet"] .file-caption'); let scroller = caption
    while (!(scroller.scrollHeight > scroller.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(scroller).overflowY)) && scroller.parentElement) scroller = scroller.parentElement
    return { top: Math.round(caption.getBoundingClientRect().top), height: Math.round(caption.getBoundingClientRect().height), scrolled: Math.round(scroller.scrollTop) }
  })
  const closed = await place(); await page.click(more)
  await page.waitForFunction(() => document.querySelector('[data-chat-session-id="quiet"] .file-caption').getBoundingClientRect().height > 1000); await sleep(500)
  const opened = await place(); assert.equal(opened.top, closed.top, JSON.stringify([closed, opened]))
  assert((await page.$eval('[data-chat-session-id="quiet"] .file-caption-text', element => element.textContent)).endsWith('END-7391'))
  await page.$eval(more, element => element.click()); await sleep(500)
  assert.equal((await place()).height, closed.height)
  await page.setViewport({ width: 1440, height: 900 }); await open('conversation')

  // The image viewer: the caption under the title, changing with the image.
  const viewer = () => page.evaluate(() => {
    const box = selector => { const element = document.querySelector(selector); if (!element) return null; const { top, bottom, height, width } = element.getBoundingClientRect(); return { top, bottom, height, width } }
    return { title: document.querySelector('.image-preview-header h2')?.textContent, caption: document.querySelector('.viewer-caption .file-caption-text')?.textContent ?? null, header: box('.image-preview-header'), strip: box('.viewer-caption'), stage: box('.image-preview-stage'), image: box('[data-preview-original]') }
  })
  const shown = title => page.waitForFunction(title => document.querySelector('.image-preview-header h2')?.textContent === title && document.querySelector('[data-preview-original]')?.getBoundingClientRect().height > 50, {}, title)
  await page.click(tile('chart.png') + ' .reply-file-main'); await shown('chart.png')
  let state = await viewer()
  assert.equal(state.caption, captions[0]); assert.equal(state.strip.top, state.header.bottom); assert(state.image.top >= state.strip.bottom)
  await page.keyboard.press('ArrowRight'); await shown('plain-1.png'); assert.equal((await viewer()).caption, null)
  await page.keyboard.press('ArrowRight'); await shown('survey.png')
  state = await viewer(); assert.equal(state.caption, long.replace('\n\n', '\n')); assert(state.strip.height < 90, JSON.stringify(state))
  for (const height of [900, 600]) {
    await page.setViewport({ width: 1440, height }); await page.click('.viewer-caption .file-caption-more'); await sleep(200)
    state = await viewer(); assert.equal(state.caption, long); assert(state.stage.height > height * .4, 'a long caption leaves the image its room: ' + JSON.stringify(state)); assert(state.image.bottom <= height && state.image.height > height * .3)
    await page.click('.viewer-caption .file-caption-more')
  }
  await page.setViewport({ width: 1440, height: 900 })
  await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('[data-image-preview]'))
  // The file viewer, for a video and for a file that can't be shown.
  for (const [name, caption] of [['clip.webm', captions[5]], ['recount-20261228.zip', zip], ['notes.txt', null]]) {
    await page.click(tile(name) + ' .reply-file-main'); await page.waitForSelector('[data-file-viewer]')
    assert.equal(await page.evaluate(() => document.querySelector('[data-file-viewer] .file-caption-text')?.textContent ?? null), caption)
    await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('[data-file-viewer]'))
  }

  // A phone, then the pictures for review.
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }); await open('conversation')
  check(await tiles(), await width())
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (shots) for (const [size, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }]]) for (const scheme of ['light', 'dark']) {
    await page.setViewport(viewport); await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]); await open('conversation')
    const shot = name => page.screenshot({ path: join(shots, `${name}-${size}-${scheme}.png`), captureBeyondViewport: false })
    const at = async (name, block) => { await page.$eval(tile(name), (element, block) => element.scrollIntoView({ block, behavior: 'instant' }), block); await sleep(400) }
    await at('chart.png', 'start'); await shot('1-files-top'); await at('plain-3.png', 'end'); await shot('2-files-end')
    await at('survey.png', 'center'); await page.click(tile('survey.png') + ' .file-caption-more'); await sleep(500); await shot('3-files-expanded'); await page.click(tile('survey.png') + ' .file-caption-more')
    await at('chart.png', 'center'); await page.click(tile('chart.png') + ' .reply-file-main'); await shown('chart.png'); await sleep(300); await shot('4-image')
    await page.keyboard.press('ArrowRight'); await shown('plain-1.png'); await page.keyboard.press('ArrowRight'); await shown('survey.png'); await sleep(300); await shot('5-image-long')
    await page.click('.viewer-caption .file-caption-more'); await sleep(300); await shot('6-image-long-expanded'); await page.keyboard.press('Escape'); await sleep(200)
    for (const [index, name] of [[7, 'clip.webm'], [8, 'recount-20261228.zip']]) { await at(name, 'center'); await page.click(tile(name) + ' .reply-file-main'); await page.waitForSelector('[data-file-viewer]'); await sleep(500); await shot(`${index}-${name.split('.').at(-1)}`); await page.keyboard.press('Escape'); await sleep(200) }
  }
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'Captions stand beside their files and under the viewers’ titles.' }))
} catch (error) {
  failed = true
  console.error(failures.join('\n') + '\nMain output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
