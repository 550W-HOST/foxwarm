import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { chooseSelectOption, readSelectOptions } from './selectDriver.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const prompts = []
let retired = false, atlasOptions = { default: 'Default', high: 'High' }
const agent = createServer(async (request, response) => {
  if (request.url === '/settings') return response.end(JSON.stringify({ retired, atlasOptions }))
  const { searchParams } = new URL(request.url, 'http://localhost')
  let body = ''
  for await (const chunk of request) body += chunk
  prompts.push({ body, ...Object.fromEntries(searchParams), finish: (text, usage) => response.end(JSON.stringify({ text, usage })) })
})
agent.listen(0, '127.0.0.1')
await once(agent, 'listening')
const fixture = await createHostFixture('acp-controls', { env: { ACP_TEST_CONTROL: 'http://127.0.0.1:' + agent.address().port } })
const route = '/api/sessions/controls'
const state = async () => (await fixture.api('GET', route + '/history')).body.session
const trigger = '[data-chat-session-id="controls"] [data-acp-trigger]'
const model = '[data-acp-selector="model"]'
const effort = '[data-acp-selector="thoughtLevel"]'
const panel = '[data-acp-panel]'
const viewer = 'synthetic-controls-viewer'
try {
  const script = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url))
  const launcher = join(fixture.root, 'launcher')
  const quote = word => "'" + word.replaceAll("'", "'\\''") + "'"
  await writeFile(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)}\n`, { mode: 0o700 })
  const config = join(fixture.data, 'state/config.yaml')
  await writeFile(config, (await readFile(config, 'utf8')) + `acpRuntimes:\n  peer:\n    profile: antigravity\n    executable: ${JSON.stringify(launcher)}\naccess:\n  identities:\n    viewer:\n      token: ${viewer}\n      surfaces:\n        webui:\n          sessions: [controls]\n`)
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
  await fixture.start()
  assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'controls', runtime: 'peer' })).status, 200)
  const page = await fixture.openApp()
  await page.setViewport({ width: 1250, height: 820 })
  async function openChat() {
    await page.evaluate(() => window.foxwarmTest.switchToSession('controls'))
    await page.waitForSelector('[data-chat-session-id="controls"] form')
  }
  async function showPanel() {
    await page.waitForSelector(trigger, { visible: true })
    await page.click(trigger)
    await page.waitForSelector(panel, { visible: true })
  }
  async function shot(file) {
    if (shots) await page.screenshot({ path: join(shots, file + '.png'), captureBeyondViewport: false })
  }
  async function start(text) {
    const index = prompts.length
    assert.equal((await fixture.api('POST', route + '/message', { text })).status, 202)
    return until(() => prompts[index], 'agent prompt ' + index)
  }
  await openChat()
  await page.waitForSelector('[data-chat-session-id="controls"] [title="Model managed by peer"]')
  assert.equal(await page.$(trigger), null)
  assert.equal((await fixture.api('POST', route + '/acp-model', { model: 'atlas' })).status, 400)
  const first = await start('Summarize the latest measurements.')
  await showPanel()
  await page.waitForFunction(() => document.querySelector('[data-acp-context]')?.textContent.includes('12,500 / 50,000'))
  assert.equal(await page.$eval('[data-acp-cost]', el => el.textContent), '0.45 EUR')
  assert.equal(await page.$('[data-acp-turn]'), null)
  assert.equal((await state()).busy, true)
  await page.waitForSelector('[data-chat-session-id="controls"] .foxwarm-context-scrollbar-info-button[data-context-usage="measured"]')
  assert.equal(await page.$eval('[data-chat-session-id="controls"] .foxwarm-context-scrollbar-info-button', el => el.textContent), '25%')
  await shot('01-live')
  first.finish('The measurements are stable.', { totalTokens: 4200, inputTokens: 3800, outputTokens: 400, cachedReadTokens: 1250, cachedWriteTokens: 0, thoughtTokens: 210 })
  await page.waitForSelector('[data-acp-turn]')
  assert.deepEqual(await page.$$eval('[data-acp-turn] dd', els => els.map(el => el.textContent)), ['3,800', '400', '1,250', '0', '210', '4,200'])
  const auth = { authorization: 'Bearer ' + viewer, 'content-type': 'application/json' }
  const scoped = await fetch(fixture.origin + route + '/history', { headers: auth })
  assert.equal(scoped.status, 200)
  const scopedSession = (await scoped.json()).session
  assert.equal(scopedSession.externalRuntime, undefined)
  // The agent owns its context: no compaction threshold presents the Session as native.
  assert.equal(scopedSession.effectiveCompactThresholdTokens, undefined)
  assert.equal((await fetch(fixture.origin + route + '/acp-model', { method: 'POST', headers: auth, body: JSON.stringify({ model: 'atlas' }) })).status, 403)
  for (const body of [{ mode: 'plan' }, { model: 'hidden' }, { thoughtLevel: 'high' }, { model: 'atlas', thoughtLevel: 'low' }]) {
    assert.equal((await fixture.api('POST', route + '/acp-model', body)).status, 400)
  }
  assert.deepEqual((await readSelectOptions(page, effort)).map(it => it.value), ['', 'default', 'low'])
  await shot('02-turn')
  // Explicitly pinning the reported model preserves the effort chosen on auto. The
  // operator can change that effort right away, but not use it on a different model.
  const selected = (selector, value) => page.waitForFunction((selector, value) => {
    const control = document.querySelector(selector)
    return control && !control.disabled && control.value === value
  }, {}, selector, value)
  await chooseSelectOption(page, effort, 'low')
  await selected(effort, 'low')
  await chooseSelectOption(page, model, 'swift')
  await selected(model, 'swift')
  await selected(effort, 'low')
  await chooseSelectOption(page, effort, 'default')
  await selected(effort, 'default')
  assert.deepEqual((await state()).externalRuntime.selection, { model: 'swift', thoughtLevel: 'default' })
  await shot('07-pin')
  await chooseSelectOption(page, model, 'atlas')
  await page.waitForSelector(effort, { hidden: true })
  assert.equal((await fixture.api('POST', route + '/acp-model', { thoughtLevel: 'low' })).status, 400)
  assert.equal((await state()).externalRuntime.model, 'swift')
  await shot('03-pending')
  await page.keyboard.press('Escape')
  await page.waitForSelector(panel, { hidden: true })
  // The saved override survives a real Main restart and Chat bootstrap, before the next prompt.
  await fixture.stop()
  await fixture.start()
  await page.reload({ waitUntil: 'networkidle0' })
  await page.waitForFunction(() => !!window.foxwarmTest)
  await openChat()
  await showPanel()
  assert.equal(await page.$eval(model, el => el.value), 'atlas')
  assert.equal(prompts.length, 1)
  const second = await start('Check the alternate model.')
  assert.equal(second.model, 'atlas')
  await page.waitForSelector(effort)
  assert.deepEqual((await readSelectOptions(page, effort)).map(it => it.value), ['', 'default', 'high'])
  await chooseSelectOption(page, effort, 'high')
  await page.waitForSelector(`${panel} [role=status]`)
  second.finish('The new model is active.')
  await page.waitForSelector('[data-acp-turn]', { hidden: true })
  await until(async () => !(await state()).busy, 'second turn finished')
  const third = await start('Verify the effort setting.')
  assert.equal(third.model, 'atlas')
  assert.equal(third.effort, 'high')
  third.finish('High effort is active.', { inputTokens: 423, outputTokens: 15 })
  await page.waitForSelector('[data-acp-turn]')
  assert.equal(await page.$$eval('[data-acp-turn] dd', els => els.length), 2)
  await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
  await page.setViewport({ width: 360, height: 640, isMobile: true, hasTouch: true })
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }])
  await page.reload({ waitUntil: 'networkidle0' })
  await openChat()
  await showPanel()
  assert(await page.$eval(panel, el => el.getBoundingClientRect().right <= window.innerWidth && el.scrollWidth <= el.clientWidth))
  assert.equal(await page.$eval(effort, el => el.value), 'high')
  await shot('04-mobile')
  await page.tap(trigger)
  // The rejected prompt is a request failure: its card carries Retry, and the status row stays quiet.
  const resume = '[data-event-action="retry"]'
  async function failAfterClear(text) {
    const before = prompts.length
    assert.equal((await fixture.api('POST', route + '/message', { text: '/session clear' })).status, 200)
    await until(async () => (await state()).externalRuntime.status === 'new', 'context cleared')
    assert.equal((await state()).externalRuntime.configOptions, undefined)
    assert.equal((await fixture.api('POST', route + '/message', { text })).status, 202)
    await until(async () => {
      const session = await state()
      return !session.busy && session.externalRuntime.canContinue && session.externalRuntime.configOptions
    }, 'retired selection rejected before prompt')
    await page.waitForSelector(resume, { visible: true })
    assert.equal(prompts.length, before)
    await showPanel()
    await page.waitForSelector(`${panel} [role=alert]`)
  }
  // The new process accepted the model and offered an updated effort menu. Use it
  // immediately, before a single prompt has been submitted to this fresh context.
  atlasOptions = { default: 'Default', medium: 'Medium' }
  await failAfterClear('Recover the new effort.')
  assert.deepEqual(await page.$$eval(`${effort} option`, options => options.map(option => [option.value, option.disabled])), [['', false], ['default', false], ['medium', false], ['high', true]])
  await shot('08-reselect-effort')
  await page.select(effort, 'medium')
  await selected(effort, 'medium')
  await page.waitForSelector(`${panel} [role=alert]`, { hidden: true })
  await page.tap(trigger)
  await page.tap(resume)
  const recovered = await until(() => prompts[3], 'resumed with replacement effort')
  assert.equal(recovered.model, 'atlas')
  assert.equal(recovered.effort, 'medium')
  assert(recovered.body.includes('Recover the new effort.'))
  recovered.finish('Recovered.')
  await page.waitForSelector('[data-chat-session-id="controls"] ::-p-text(Recovered.)')
  await until(async () => {
    const session = await state()
    // Clear needs the processor itself to have finished, not only the turn.
    return !session.busy && !session.runtimeState?.processing && session.externalRuntime.status === 'complete'
  }, 'recovery completed')
  // A successful open that discovers no options still lets the operator clear the choice.
  retired = true
  await failAfterClear('Return to the runtime settings.')
  await page.tap(trigger)
  await shot('05-interrupted')
  await showPanel()
  assert.deepEqual(await page.$$eval(`${model} option`, options => options.map(option => [option.value, option.disabled])), [['', false], ['atlas', true]])
  await shot('06-recover')
  await page.select(model, '')
  await until(async () => !(await state()).externalRuntime.selection, 'follow runtime')
  await page.waitForSelector(panel, { hidden: true })
  await page.tap(resume)
  const last = await until(() => prompts[4], 'resumed prompt')
  assert(last.body.includes('Return to the runtime settings.'))
  assert.equal(last.model, 'swift')
  assert.equal(last.effort, 'default')
  last.finish('Done.')
  await until(async () => !(await state()).busy, 'final turn finished')
  await fixture.stop()
} catch (error) {
  await fixture.retainDiagnostics()
  throw error
} finally {
  await fixture.cleanup()
  agent.close()
}
