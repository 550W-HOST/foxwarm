// The files a turn changed: one line under the turn's last activity once it ends, listed in place
// when opened, documents first and code folded; a document opens in the file viewer.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)

const write = (id, filePath, content = 'text\n') => functionCall(id, 'write', { filePath, content, createDirs: true })
const say = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
const steps = [
  () => [write('w1', 'docs/release-notes.md', '# Release notes\n\nSearch is faster.\n'), write('w2', 'docs/upgrade-guide.md', '# Upgrade guide\n'), write('w3', 'site/index.html', '<h1>Hello</h1>')],
  () => [say('The documents are drafted. Now the code.'), write('w4', 'src/search.ts', 'export {}\n'), write('w5', 'src/index.ts', 'export {}\n'), write('w6', 'package.json', '{}\n'),
    functionCall('e1', 'edit', { filePath: 'docs/release-notes.md', oldText: 'faster', newText: 'much faster' })],
  () => [say('Everything is ready to read.')],
  () => [functionCall('e2', 'edit', { filePath: 'docs/upgrade-guide.md', oldText: '# Upgrade guide', newText: '# Upgrading' })],
  () => [say('Renamed the guide.')],
]
let step = 0, hold = null
const model = createServer(async (request, response) => {
  let raw = ''
  for await (const chunk of request) raw += chunk
  responsesHistory(JSON.parse(raw))
  if (step === 2) await new Promise(done => { hold = done })
  const output = steps[step++]?.() ?? [say('done')]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'r' + step, output, usage: { input_tokens: 10, output_tokens: 4 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')

const fixture = await createHostFixture('turn-files')
try {
  await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:${model.address().port}\n    apiKey: synthetic\n    models: [wire]\n`)
  await fixture.start()
  const id = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'release' })).body.sessionId
  const route = '/api/sessions/' + encodeURIComponent(id)
  await fixture.api('POST', route + '/name', { name: 'Prepare the release' })
  const idle = text => until(async () => { const { session } = (await fixture.api('GET', route + '/state')).body; return !session.busy && session.lastReplyExcerpt?.includes(text) }, text)
  const page = await fixture.openApp()
  await page.setViewport({ width: 1280, height: 860 })
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${id}"]`)
  await fixture.api('POST', route + '/message', { text: 'Write the release documents and add search' })

  // Nothing while the turn runs; the line appears when it ends, once, under its last activity.
  await until(() => hold, 'the last request')
  await page.waitForFunction(() => document.querySelectorAll('[data-timeline-activity]').length >= 2)
  await sleep(500)
  assert.equal(await page.$('[data-turn-files]'), null)
  hold()
  await idle('ready to read')
  await page.waitForSelector('[data-turn-files]', { timeout: 20000 })
  const lines = target => target.$$eval('[data-timeline-activity]', rows => rows.map(row => row.querySelector('[data-turn-files-toggle]')?.textContent ?? null))
  assert.deepEqual(await lines(page), [null, 'Changed 6 files: release-notes.md, index.html, …'])

  // Opening animates the height; a press before it settles lands elsewhere.
  const press = async (selector, expanded) => {
    await page.click(selector)
    await page.waitForSelector(`${selector}[aria-expanded="${expanded}"]`)
    await sleep(500)
  }
  await press('[data-turn-files-toggle]', true)
  const listed = scope => page.$$eval(`${scope} > ul > [data-turn-file]`, rows => rows.map(row => [row.dataset.turnFile.split('/').pop(), row.textContent.includes('New')]))
  assert.deepEqual(await listed('[data-turn-files-list]'), [['release-notes.md', true], ['index.html', true], ['upgrade-guide.md', true]])
  assert.equal(await page.$eval('[data-turn-files-code]', button => button.textContent), '3 code and other files')
  await press('[data-turn-files-code]', true)
  assert.equal((await listed('[data-turn-files-list]')).length, 6)
  await press('[data-turn-files-code]', false)

  await page.click('[data-turn-file$="release-notes.md"] button')
  await page.waitForFunction(() => document.querySelector('[data-file-viewer]')?.textContent.includes('Search is much faster.'), { timeout: 20000 })
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-file-viewer]'))
  await page.click('[data-turn-file$="index.html"] a')
  await page.waitForSelector('[role="menu"]')
  await page.keyboard.press('Escape')

  // The next turn has its own line, and an edited file isn't marked new.
  await fixture.api('POST', route + '/message', { text: 'Rename the upgrade guide' })
  await idle('Renamed')
  await page.waitForFunction(() => document.querySelectorAll('[data-turn-files]').length === 2, { timeout: 20000 })
  assert.deepEqual(await lines(page), [null, 'Changed 6 files: release-notes.md, index.html, …', 'Changed 1 file: upgrade-guide.md'])

  // The page reads the same from the server.
  await page.reload({ waitUntil: 'load' })
  await page.waitForFunction(() => document.querySelectorAll('[data-turn-files]').length === 2, { timeout: 20000 })

  // The line looks like the activity line above it, and takes the whole row for a press and its hover.
  for (const [name, viewport] of [['wide', { width: 1280, height: 860 }], ['narrow', { width: 640, height: 860 }], ['phone', { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }]]) {
    const look = await page.browser().newPage()
    await look.setViewport(viewport)
    await look.goto(fixture.origin + '/#' + encodeURIComponent(id), { waitUntil: 'load' })
    await look.waitForFunction(() => document.querySelectorAll('[data-turn-files]').length === 2, { timeout: 20000 })
    await sleep(500)
    const [activity, files, row] = await look.evaluate(() => {
      const row = document.querySelector('[data-turn-files]').closest('[data-timeline-activity]')
      const line = button => {
        const box = button.getBoundingClientRect(), arrow = button.querySelector('svg').getBoundingClientRect(), text = document.createRange()
        // The letters themselves: a box around them is as high as its line, whatever the font.
        text.selectNodeContents(document.createTreeWalker(button, NodeFilter.SHOW_TEXT).nextNode())
        const words = text.getBoundingClientRect()
        return { height: box.height, left: box.left, arrow: [arrow.left, arrow.width, arrow.top - box.top], text: [words.left, words.top - box.top], color: getComputedStyle(button).color, top: box.top, bottom: box.bottom, right: box.right }
      }
      return [...['[data-activity-toggle="top"]', '[data-turn-files-toggle]'].map(selector => line(row.querySelector(selector))), row.getBoundingClientRect().right]
    })
    for (const key of ['height', 'left', 'arrow', 'text', 'color']) assert.deepEqual(files[key], activity[key], `${name}: ${key}`)
    assert.equal(files.right, row, `${name}: the whole row`)
    assert.equal(files.top, activity.bottom, `${name}: nothing between the lines`)
    if (shots) {
      const { x, y } = await look.$eval('[data-turn-files-toggle]', button => { const box = button.getBoundingClientRect(); return { x: box.right - 20, y: box.top + box.height / 2 } })
      if (name !== 'phone') await look.mouse.move(x, y)
      await sleep(200)
      await look.screenshot({ path: join(shots, `line-${name}.png`), captureBeyondViewport: false })
    }
    await look.close()
  }

  if (shots) for (const [size, locale, mode] of [['desktop', 'en', 'light'], ['desktop', 'zh-CN', 'dark'], ['phone', 'en', 'dark'], ['phone', 'zh-CN', 'light']]) {
    const look = await page.browser().newPage()
    await look.evaluateOnNewDocument((locale, theme) => { localStorage.setItem('foxwarm_locale_v1', locale); localStorage.setItem('foxwarm_theme_selection_v3', theme) }, locale, JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode }))
    await look.setViewport(size === 'phone' ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width: 1280, height: 860 })
    await look.goto(fixture.origin + '/#' + encodeURIComponent(id), { waitUntil: 'load' })
    await look.waitForFunction(() => document.querySelectorAll('[data-turn-files]').length === 2, { timeout: 20000 })
    await sleep(500)
    await look.screenshot({ path: join(shots, `${size}-${locale}-${mode}-closed.png`), captureBeyondViewport: false })
    await look.click('[data-turn-files-toggle]')
    await sleep(500)
    if (size === 'phone') {
      const [right, edge] = await look.evaluate(() => {
        const row = document.querySelector('[data-turn-file]')
        const name = [...row.querySelectorAll('span')].find(span => span.textContent.endsWith('.md'))
        const text = name.textContent
        name.textContent = 'a-long-file-name-'.repeat(6) + '.md'
        const result = [Math.max(...[...row.querySelectorAll('span')].map(span => span.getBoundingClientRect().right)), row.parentElement.getBoundingClientRect().right]
        name.textContent = text
        return result
      })
      assert.ok(right <= edge + 1, `${right} > ${edge}`)
    }
    await look.screenshot({ path: join(shots, `${size}-${locale}-${mode}-open.png`), captureBeyondViewport: false })
    await look.close()
  }
  console.log('Turn files browser test passed.')
} catch (error) {
  await fixture.retainDiagnostics?.()
  throw error
} finally {
  await fixture.cleanup()
  model.close()
}
