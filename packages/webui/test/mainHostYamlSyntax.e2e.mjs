// YAML editors against a real Main: saving YAML that doesn't parse shows where, in the active
// language, and puts the cursor on that line. Covers the models, application config and tool
// authorization editors. FOXWARM_SCREENSHOT_DIR=<dir> also saves screenshots. All data is fictional.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const fixture = await createHostFixture('yaml-syntax', {})
const errors = []
try {
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
  await fixture.start()
  if (shots) await mkdir(shots, { recursive: true })
  const page = await fixture.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1440, height: 900 })
  // A save can be held to type while it runs.
  let hold = false, held = null
  await page.setRequestInterception(true)
  page.on('request', request => {
    if (hold && request.method() === 'POST' && /\/api\/setup\/(config|models|authorization)$/.test(new URL(request.url()).pathname)) held = request
    else void request.continue()
  })
  await page.evaluate(() => { location.hash = 'setup' })

  const cases = [
    { section: 'models', before: page => page.click('[data-models-view="yaml"]'), editor: 'Models YAML editor', save: 'Save models', yaml: 'default: local/wire\nproviders: ]\n', line: 2, column: 12 },
    { section: 'config', editor: 'Application config YAML editor', save: 'Save config', yaml: 'bot:\n  name: First\nx: ]\n', line: 3, column: 4 },
    { section: 'authorization', editor: 'Tool authorization YAML editor', save: 'Save policy', yaml: 'version: 1\nx: ]\n', line: 2, column: 4 },
  ]
  for (const { section, before, editor, save, yaml, line, column } of cases) {
    await chooseManagementSection(page, section)
    if (before) { await page.waitForSelector('[data-models-view="yaml"]'); await before(page) }
    const textbox = `[aria-label="${editor}"] [role="textbox"]`
    await page.waitForSelector(textbox, { visible: true })
    await page.focus(textbox)
    await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control')
    await page.keyboard.sendCharacter(yaml)
    // Move the cursor away from the error first, so the save is what puts it there.
    await page.keyboard.down('Control'); await page.keyboard.press('Home'); await page.keyboard.up('Control')
    await page.evaluate(label => [...document.querySelectorAll('button')].find(button => button.textContent === label)?.click(), save)
    const message = `YAML syntax error at line ${line}, column ${column}.`
    await page.waitForFunction(text => document.body.innerText.includes(text), { timeout: 10000 }, message)
    await page.waitForFunction((label, expected) => {
      const active = document.querySelector(`[aria-label="${label}"] .cm-activeLine`)
      return active?.textContent === expected && document.activeElement?.closest(`[aria-label="${label}"]`)
    }, { timeout: 5000 }, editor, yaml.split('\n')[line - 1])
    if (shots) await page.screenshot({ path: join(shots, `${section}-yaml-syntax.png`) })

    // A save that fails after the text changed shows nothing and leaves the cursor where typing is.
    hold = true; held = null
    await page.evaluate(label => [...document.querySelectorAll('button')].find(button => button.textContent === label)?.click(), save)
    const deadline = Date.now() + 5000
    while (!held && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(held, `the ${section} save was held`)
    hold = false
    await page.focus(textbox)
    await page.keyboard.down('Control'); await page.keyboard.press('End'); await page.keyboard.up('Control')
    await page.keyboard.press('Enter'); await page.keyboard.type('# more edits')
    const finished = page.waitForResponse(response => response.request() === held)
    await held.continue()
    await finished
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(await page.$eval(`[aria-label="${editor}"] .cm-activeLine`, line => line.textContent), '# more edits', `${section}: the cursor stays on the new text`)
    assert.equal(await page.evaluate(text => document.body.innerText.includes(text), message), false, `${section}: no message for text that changed`)
  }
  assert.deepEqual(errors, [])
  console.log('main host YAML syntax e2e passed')
} catch (error) {
  await fixture.retainDiagnostics()
  throw error
} finally {
  await fixture.cleanup()
}
