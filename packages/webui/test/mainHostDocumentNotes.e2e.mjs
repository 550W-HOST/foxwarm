// Notes on documents: written on selected text, a clicked block, a source line and a place in an
// image; kept while the viewer closes; sent from the viewer or with the next message; moved to a
// new version of the file; and a sent note opens its place again.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'

const shots = process.env.FOXWARM_SCREENSHOT_DIR ? join(process.env.FOXWARM_SCREENSHOT_DIR, 'document-notes') : null
if (shots) await mkdir(shots, { recursive: true })

const GUIDE = `# Release 0.5.0

This version makes plan changes fairer.

## Before and now

| Case | Before | Now |
| --- | --- | --- |
| Upgrade on Wednesday | 4 days refunded | 4.5 days refunded |
| Yearly to monthly | At once | At the end of the term |

## Upgrade steps

1. Back up the billing database.
2. Stop the invoice timer and wait for the current run.
3. Deploy 0.5.0 and run the migration.
`
const BRIEF = `## Next

- Review the notes
- Announce on Friday
`
const say = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
let calls = 0
let chartPath = ''
const received = []
const model = createServer(async (request, response) => {
  let raw = ''
  for await (const chunk of request) raw += chunk
  const last = responsesHistory(JSON.parse(raw)).at(-1)
  received.push(JSON.stringify(last))
  const output = ++calls === 1 ? [functionCall('w1', 'write', { filePath: 'docs/release.md', content: GUIDE, createDirs: true }), functionCall('w2', 'ctl', { command: 'session brief docs/brief.md', summary: 'Bind the brief' }), functionCall('w3', 'write', { filePath: 'docs/brief.md', content: BRIEF, createDirs: true })] : [say(calls === 2 ? `The release notes are ready. See the [chart](${chartPath}).` : `Done ${calls}.`)]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'r' + calls, output, usage: { input_tokens: 10, output_tokens: 4 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')

const fixture = await createHostFixture('document-notes')
let page
try {
  await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:${model.address().port}\n    apiKey: synthetic\n    models: [wire]\n`)
  await fixture.start()
  chartPath = join(fixture.data, 'agents/main/docs/chart.png')
  const create = async (sessionId, name) => {
    const id = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId })).body.sessionId
    await fixture.api('POST', `/api/sessions/${encodeURIComponent(id)}/name`, { name })
    return id
  }
  const id = await create('release', 'Prepare the release')
  const other = await create('website', 'Website')
  const route = '/api/sessions/' + encodeURIComponent(id)
  const state = async session => (await fixture.api('GET', `/api/sessions/${encodeURIComponent(session)}/state`)).body.session
  const idle = (session, count) => until(async () => { const now = await state(session); return !now.busy && now.messageCount >= count }, `${session} idle at ${count}`)
  await fixture.api('POST', route + '/message', { text: 'Write the release notes' })
  await idle(id, 4)
  page = await fixture.openApp()
  await page.setViewport({ width: 1440, height: 900 })
  const show = async session => {
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), session)
    await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${session}"]`)
  }
  await show(id)
  const openFile = async target => {
    await target.waitForSelector('[data-turn-files-toggle]', { timeout: 20000 })
    // The timeline is still filling in after a load, and a click on a moving row misses it.
    await sleep(700)
    if (!await target.$('[data-turn-file]')) { await target.click('[data-turn-files-toggle]'); await target.waitForSelector('[data-turn-file$="release.md"] button'); await sleep(500) }
    await target.click('[data-turn-file$="release.md"] button')
    await target.waitForSelector('[data-file-viewer-rendered] table')
    await sleep(200)
  }
  await openFile(page)

  // Selected text: the bar, the box beside it, a highlight with its number.
  const select = (target, words) => target.evaluate(words => {
    const root = document.querySelector('[data-file-viewer-rendered]')
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf(words)
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(node, at); range.setEnd(node, at + words.length)
      getSelection().removeAllRanges(); getSelection().addRange(range)
      return true
    }
    return false
  }, words)
  const write = async (target, comment) => {
    await target.waitForSelector('[data-note-comment]')
    await target.type('[data-note-comment]', comment)
    await target.click('[data-note-save]')
    await target.waitForFunction(() => !document.querySelector('[data-note-comment]'))
  }
  assert.equal(await select(page, '4.5 days refunded'), true)
  await page.waitForFunction(() => document.querySelector('[data-selection-action="note"]')?.closest('[data-selection-action-bar]').style.visibility === 'visible')
  if (shots) await page.screenshot({ path: join(shots, 'select-en-light.png'), captureBeyondViewport: false })
  await page.click('[data-selection-action="note"]')
  await write(page, 'Say it in hours.')
  await page.waitForSelector('[data-note-marker="1"]')

  // A clicked block, chosen after Comment.
  await page.click('[data-file-viewer] [data-note-write]')
  await page.waitForSelector('[data-note-hint]')
  const step = await page.evaluateHandle(() => [...document.querySelectorAll('[data-file-viewer-rendered] li')].find(item => item.textContent.includes('Stop the invoice')))
  await step.click()
  await write(page, 'Add how to go back to 0.4.')
  await page.click('[data-notes-toggle]')
  const listed = () => page.$$eval('[data-notes-bar] [data-note]', rows => rows.map(row => row.textContent))
  assert.deepEqual(await listed(), ['1Say it in hours.Line 94.5 days refunded', '2Add how to go back to 0.4.Line 15Stop the invoice timer and wait for the current run.'])
  if (shots) await page.screenshot({ path: join(shots, 'list-en-light.png'), captureBeyondViewport: false })

  // Escape leaves the box first, then the viewer; the notes wait in the composer.
  await page.click('[data-note-marker="1"]')
  await page.waitForSelector('[data-note-comment]')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-note-comment]'))
  assert.ok(await page.$('[data-file-viewer]'))
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer]'))
  assert.equal(await page.$eval('[data-composer-notes-toggle]', button => button.textContent), '2 comments')

  // The file changes: one note follows its line, the other says its text changed.
  const path = await page.$eval('[data-turn-file$="release.md"]', row => row.dataset.turnFile)
  await writeFile(path, (await readFile(path, 'utf8')).replace('This version', 'A new first line.\n\nThis version').replace('4.5 days refunded', '108 hours refunded'))
  await openFile(page)
  await page.click('[data-notes-toggle]')
  await page.waitForFunction(() => document.querySelector('[data-notes-bar]')?.textContent.includes('Text changed'))
  assert.match((await listed())[1], /Line 17/)
  // A change while the viewer is open is offered, not applied, and Send waits for it.
  await writeFile(path, 'Intro\n' + await readFile(path, 'utf8'))
  await page.click('[data-notes-send]')
  await page.waitForSelector('[data-file-viewer-newer]')
  assert.match((await listed())[1], /Line 17/)
  await page.click('[data-file-viewer-newer] button')
  await page.waitForFunction(() => /Line 18/.test(document.querySelector('[data-notes-bar]').textContent))
  await page.click('[data-notes-send]')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer]'))
  await idle(id, 6)
  const sent = received.at(-1)
  assert.ok(sent.includes(JSON.stringify(`<quote file="${path}" node="master" state="changed">4.5 days refunded</quote>\nSay it in hours.\n\n<quote file="${path}" node="master" lines="18">Stop the invoice timer and wait for the current run.</quote>\nAdd how to go back to 0.4.`).slice(1, -1)), sent)
  assert.equal(await page.$('[data-composer-notes]'), null)

  // A sent note names its place and opens it.
  await page.waitForFunction(() => document.querySelectorAll('[data-message-quote-place]').length === 2)
  assert.deepEqual(await page.$$eval('[data-message-quote-place]', places => places.map(place => place.textContent)), ['release.md · Text changed', 'release.md · Line 18'])
  if (shots) await page.screenshot({ path: join(shots, 'sent-en-light.png'), captureBeyondViewport: false })
  await (await page.$$('[data-message-quote-open]'))[1].click()
  await page.waitForSelector('[data-file-viewer-rendered] li')

  // Source view: the cursor's line. The note goes with the next message, before its words.
  await page.evaluate(() => [...document.querySelectorAll('[data-file-viewer-markdown-mode] button')].at(-1).click())
  await page.waitForSelector('[data-file-viewer] .cm-line')
  await (await page.$$('[data-file-viewer] .cm-line'))[3].click()
  await page.click('[data-file-viewer] [data-note-write]')
  await write(page, 'Shorter.')
  await page.waitForSelector('.cm-fw-note')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer]'))
  await page.click('[data-composer-notes-toggle]')
  await page.waitForSelector('[data-composer-notes] [data-note]')
  if (shots) await page.screenshot({ path: join(shots, 'composer-en-light.png'), captureBeyondViewport: false })
  await page.click('[data-composer-notes-toggle]')
  await page.click('.foxwarm-chat-composer [contenteditable="true"]')
  await page.keyboard.type('Please fix this too.')
  await page.keyboard.down('Control')
  await page.keyboard.press('Enter')
  await page.keyboard.up('Control')
  await idle(id, 8)
  assert.match(received.at(-1), /lines=\\"4\\" state=\\"unchecked\\">A new first line\.<\/quote>\\nShorter\.\\n\\nPlease fix this too\./)

  // Another Session can be chosen; it opens and has the message.
  await openFile(page)
  await select(page, 'Upgrade steps')
  await page.waitForFunction(() => document.querySelector('[data-selection-action="note"]')?.closest('[data-selection-action-bar]').style.visibility === 'visible')
  await page.click('[data-selection-action="note"]')
  await write(page, 'Link this from the website.')
  await page.click('[data-notes-target]')
  await page.type('[data-notes-bar] [data-session-selector-input]', 'Website')
  await page.waitForSelector(`[data-session-option="${other}"]`)
  await page.click(`[data-session-option="${other}"]`)
  await page.click('[data-notes-send]')
  await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${other}"]`)
  await idle(other, 2)
  assert.match(received.at(-1), /Link this from the website\./)

  // A place in an image, in the image's own pixels.
  await show(id)
  await page.screenshot({ path: chartPath, captureBeyondViewport: false })
  const chart = `.foxwarm-chat-root[data-chat-session-id="${id}"] a.foxwarm-code-link[data-code-label$="chart.png"]`
  await page.waitForSelector(chart)
  await sleep(700)
  await page.click(chart)
  await page.waitForFunction(() => { const view = document.querySelector('[role="menu"] [data-context-menu-key="view"]'); return view && !view.disabled }, { polling: 100 })
  await page.click('[role="menu"] [data-context-menu-key="view"]')
  await page.waitForSelector('.image-preview-header [data-note-write]')
  await page.click('.image-preview-header [data-note-write]')
  await sleep(200)
  const image = await page.$eval('[data-image-notes]', layer => { const { left, top, width, height } = layer.getBoundingClientRect(); return { left, top, width, height } })
  const at = (x, y) => [image.left + image.width * x, image.top + image.height * y]
  await page.mouse.move(...at(.25, .25))
  await page.mouse.down()
  await page.mouse.move(...at(.4, .4), { steps: 4 })
  await page.mouse.up()
  await write(page, 'Bigger labels here.')
  await page.waitForSelector('[data-image-notes] [data-note-marker="1"]')
  if (shots) await page.screenshot({ path: join(shots, 'image-en-light.png'), captureBeyondViewport: false })
  let before = received.length
  await page.click('[data-notes-send]')
  await until(() => received.length > before, 'the image note')
  const region = /chart\.png\\" node=\\"master\\" region=\\"(\d+),(\d+),(\d+),(\d+)\\"><\/quote>\\nBigger labels here\./.exec(received.at(-1))?.slice(1).map(Number)
  assert.ok(region && [360, 225, 216, 135].every((value, index) => Math.abs(value - region[index]) <= 3), received.at(-1))

  // The brief, in the panel's reader: its notes go to its own Session.
  await page.click(`[data-chat-session-id="${id}"] [data-session-panel-toggle]`)
  await page.waitForSelector('[data-brief-open-pane]')
  await sleep(500)
  await page.click('[data-brief-open-pane]')
  const reader = '[data-brief-pane]'
  await page.waitForSelector(`${reader} [data-note-write]`)
  await page.click(`${reader} [data-note-write]`)
  await (await page.evaluateHandle(reader => [...document.querySelectorAll(`${reader} li`)].at(-1), reader)).click()
  await write(page, 'Thursday is better.')
  await page.waitForSelector(`${reader} [data-notes-bar]`)
  if (shots) await page.screenshot({ path: join(shots, 'brief-en-light.png'), captureBeyondViewport: false })
  before = received.length
  await page.click(`${reader} [data-notes-send]`)
  await until(() => received.length > before, 'the brief note')
  assert.match(received.at(-1), /<quote brief=\\"[^"]*release\\" lines=\\"4\\">Announce on Friday<\/quote>\\nThursday is better\./)
  await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${id}"]`)

  // Phone, Chinese: the header keeps Comment and a menu; the box is a sheet.
  for (const [locale, mode] of [['zh-CN', 'light'], ['en', 'dark']]) {
    const phone = await page.browser().newPage()
    await phone.evaluateOnNewDocument((locale, theme) => { localStorage.setItem('foxwarm_locale_v1', locale); localStorage.setItem('foxwarm_theme_selection_v3', theme) }, locale, JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode }))
    await phone.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    await phone.goto(fixture.origin + '/#' + encodeURIComponent(id), { waitUntil: 'load' })
    await openFile(phone)
    await phone.click('[data-file-viewer] [data-note-write]')
    const block = await phone.evaluateHandle(() => [...document.querySelectorAll('[data-file-viewer-rendered] li')].at(-1))
    await block.click()
    await phone.waitForSelector('[data-bottom-sheet] [data-note-comment]')
    await phone.type('[data-note-comment]', 'OK?')
    await sleep(400)
    if (shots) await phone.screenshot({ path: join(shots, `phone-write-${locale}-${mode}.png`), captureBeyondViewport: false })
    await phone.click('[data-note-save]')
    await phone.waitForSelector('[data-notes-bar]')
    await sleep(300)
    if (shots) await phone.screenshot({ path: join(shots, `phone-bar-${locale}-${mode}.png`), captureBeyondViewport: false })
    await phone.click('[data-file-viewer-more]')
    await phone.waitForSelector('[role="menu"], [data-bottom-sheet]')
    await phone.keyboard.press('Escape')
    await phone.close()
  }
  if (shots) {
    // The unsent phone notes, seen on a desktop in the other language and mode.
    const look = await page.browser().newPage()
    await look.evaluateOnNewDocument(theme => { localStorage.setItem('foxwarm_locale_v1', 'zh-CN'); localStorage.setItem('foxwarm_theme_selection_v3', theme) }, JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'dark' }))
    await look.setViewport({ width: 1440, height: 900 })
    await look.goto(fixture.origin + '/#' + encodeURIComponent(id), { waitUntil: 'load' })
    await look.waitForSelector('[data-composer-notes-toggle]')
    await sleep(700)
    await look.click('[data-composer-notes-toggle]')
    await sleep(300)
    await look.screenshot({ path: join(shots, 'composer-zh-CN-dark.png'), captureBeyondViewport: false })
    await look.click('[data-composer-notes-toggle]')
    await openFile(look)
    await look.click('[data-notes-toggle]')
    await look.click('[data-note-marker="1"]')
    await look.waitForSelector('[data-note-comment]')
    await sleep(300)
    await look.screenshot({ path: join(shots, 'edit-zh-CN-dark.png'), captureBeyondViewport: false })
    await look.close()
  }
  console.log('Document notes browser test passed.')
} catch (error) {
  if (shots && page) await page.screenshot({ path: join(shots, 'failure.png'), captureBeyondViewport: false }).catch(() => {})
  await fixture.retainDiagnostics?.()
  throw error
} finally {
  await fixture.cleanup()
  model.close()
}
