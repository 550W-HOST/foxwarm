// Real Session settings, file tools and turn completion against a scripted Responses provider.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
import { revealed } from './globalSearchHelpers.mjs'
import { screenshotDir } from './screenshots.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { catalog } from './i18nCatalog.mjs'

const shots = screenshotDir(import.meta.url)
const panel = '[data-session-panel-section="brief"]'
const toggle = '[data-chat-session-id="release"] [data-session-panel-toggle]'
const dot = '[data-session-panel-brief-dot]'
const mobile = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const desktop = { width: 1440, height: 900 }
const final = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
const shot = async (page, name) => {
  if (!shots) return
  if (!page.viewport().isMobile) await page.mouse.move(2, 2)
  await sleep(500)
  await page.screenshot({ path: join(shots, name + '.jpg'), quality: 90, captureBeyondViewport: false })
}

function draft(task) {
  return `## Needs a decision

Choose a date for the spring release. The design review is on Friday.

## In progress

- Review the new search filters: ${task}
- Compare the gallery layout with the original request: sessionId=release msg#1
- Check keyboard navigation in src/gallery.ts:28.
- Send the revised screenshots to the translation team.

## Preview

[Gallery](https://example.test/gallery) · https://example.test/news/（本周更新）

<foxwarm-commit node="master" path="/project" id="123456abcdef" />

## Versions

| Environment | Version | Status |
| --- | --- | --- |
| Preview | 1.4 | Ready |
| Production | 1.3 | Running |

## Follow-up

- Check image descriptions on the gallery page.
- Update the quick start after launch.`
}

function provider() {
  let sequence = 0
  const state = { task: '', resume: null }
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const history = responsesHistory(JSON.parse(raw))
    const user = history.filter(item => item.role === 'user').at(-1)?.content?.map(part => part.text || '').join('') ?? ''
    const outputs = new Set(history.filter(item => item.type === 'function_call_output').map(item => item.call_id))
    const complete = output => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: `brief-${++sequence}`, output, usage: { input_tokens: 30, output_tokens: 5 } } }) + '\n\n')
    }
    const filePath = '$fw_agentdir/docs/release.md'
    if (user.includes('Prepare a brief')) {
      if (!outputs.has('bind')) return complete([functionCall('bind', 'ctl', { command: 'session brief docs/release.md', summary: 'Bind the brief' })])
      if (!outputs.has('write')) return complete([functionCall('write', 'write', { filePath, createDirs: true, content: draft(state.task) })])
      return complete(final('The brief is ready.'))
    }
    if (user.includes('Update the schedule')) {
      if (!outputs.has('edit')) return complete([functionCall('edit', 'edit', { filePath, edits: [
        { oldText: 'Friday', newText: 'Thursday' }, { oldText: '1.4', newText: '1.5' }, { oldText: 'after launch', newText: 'before launch' },
      ] })])
      state.resume = () => complete(final('The design review moved to Thursday.'))
      return
    }
    if (user.includes('Add a note') && !outputs.has('exec')) return complete([functionCall('exec', 'exec', {
      summary: 'Record the launch date', command: `node -e "require('fs').appendFileSync('docs/release.md', '\\n\\nLaunch confirmed.')"`,
    })])
    complete(final('Launch recorded.'))
  })
  return { state, server }
}

async function openAs(fixture, browser, token, viewport = desktop, locale = 'en', mode = 'light') {
  const context = await browser.createBrowserContext()
  await context.setCookie({ name: 'foxwarm_token', value: token, url: fixture.origin, path: '/' })
  const page = await context.newPage()
  await page.setViewport(viewport)
  await page.evaluateOnNewDocument((locale, mode) => {
    localStorage.setItem('foxwarm_locale_v1', locale)
    localStorage.setItem('foxwarm_simple_topic_v1', 'release')
    localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode }))
  }, locale, mode)
  await page.goto(fixture.origin + '/#tab/chat:release')
  await waitForWebUiReady(page)
  await page.waitForSelector('[data-chat-session-id="release"]')
  return page
}

async function openMenu(page) {
  const button = await page.waitForSelector('[data-chat-session-id="release"] button[aria-expanded]:has(svg.lucide-menu), [data-chat-session-id="release"] button:has([data-session-menu-brief-dot])', { visible: true })
  await button.click()
  await page.waitForSelector('[data-session-action="brief"]', { visible: true })
}

test('a bound brief follows writes, has personal read marks and opens in the allowed readers', async () => {
  const { state, server } = provider()
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const fixture = await createHostFixture('session-brief')
  const api = fixture.api
  const send = async text => assert.equal((await api('POST', '/api/sessions/release/message', { text })).status, 202)
  const idle = async text => until(async () => {
    const { body } = await api('GET', '/api/sessions/release/history')
    return !body.session?.busy && body.messages.some(row => row.parts?.some(part => part.text?.includes(text)))
  }, text, 20_000)
  let page
  try {
    await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:${server.address().port}\n    apiKey: synthetic-brief\n    models: [wire]\n`)
    await appendFile(join(fixture.data, 'state/config.yaml'), `access:
  identities:
    reviewer: {token: synthetic-reviewer, surfaces: {webui: {role: member, agents: [main]}}}
    reader: {token: synthetic-reader, surfaces: {webui: {sessions: [release]}}}
`)
    await fixture.start()
    assert.equal((await api('POST', '/api/sessions', { agentId: 'main', sessionId: 'release' })).status, 200)
    await api('POST', '/api/sessions/release/name', { name: 'Spring release' })
    state.task = (await api('POST', '/api/tasks', { title: 'Review search filters' })).body.task.id
    page = await fixture.openApp()
    await page.setViewport(desktop)
    await page.evaluate(() => window.foxwarmTest.switchToSession('release'))
    await page.waitForSelector('[data-chat-session-id="release"]')
    await page.click(toggle)
    await page.waitForSelector('[data-session-panel="release"]')
    assert.equal(await page.$(panel), null)
    await send('Prepare a brief for the spring release.')
    await idle('The brief is ready.')
    await page.waitForSelector(`${panel} [data-brief-expand]`)
    assert.equal(await page.$('[data-brief-changes]'), null)
    assert.equal(await page.$eval(`${panel} .foxwarm-code-link`, a => a.dataset.codeStartLine), '28')
    assert.equal(await page.$eval(`${panel} a[href*="/news/"]`, a => a.textContent), 'https://example.test/news/')
    // A queue change makes Chat reread history. No turn runs to repair a lost stamp via realtime.
    const queued = await api('POST', '/api/sessions/release/message', {
      text: 'Review the release notes later', delivery: 'no-wake', clientMessageId: 'brief-refresh',
    })
    assert.ok(queued.status === 200 || queued.status === 202)
    await page.waitForSelector('[data-queued-preview]')
    assert.ok(await page.$(`${panel} [data-brief-expand]`), 'the brief stays visible after the queue refresh')
    assert.equal((await api('DELETE', '/api/sessions/release/queue/brief-refresh')).status, 200)
    await page.click(toggle)
    assert.equal(await page.$(dot), null)
    await send('Update the schedule and the preview version.')
    // Deliberately hold the final model response: the dot must come from the edit itself.
    await page.waitForSelector(dot)
    await until(() => !!state.resume, 'edit result')
    await shot(page, 'desktop-en-light-unread')
    state.resume()
    state.resume = null
    await idle('The design review moved')
    await page.click(toggle)
    await page.waitForSelector('[data-brief-below]')
    assert.equal(await page.$(dot), null)
    assert.equal((await page.$$(`${panel} [data-brief-changed]`)).length, 3)
    await shot(page, 'desktop-en-light-panel')
    await page.click('[data-brief-expand]')
    await page.click('[data-brief-commit]')
    await page.waitForSelector('[role="menuitem"]')
    await shot(page, 'desktop-en-light-commit')
    await page.keyboard.press('Escape')
    await page.click('[data-brief-changes] button')
    assert.equal(await page.$('[data-brief-changed]'), null)
    await page.click('[data-brief-open-pane]')
    await page.waitForSelector('[data-brief-pane]')
    await page.reload()
    await waitForWebUiReady(page)
    const pane = '[data-brief-pane="release"]'
    await page.waitForSelector(`${pane} [data-brief-body]`)
    await shot(page, 'desktop-en-light-pane')
    await page.click(`${pane} [data-reference="sessionId=release msg#1"]`)
    await revealed(page, 'release', 'Prepare a brief')
    await page.click(toggle)
    await openMenu(page)
    await page.click('[data-session-action="brief"]')
    await page.waitForSelector(pane)
    await page.click(`${pane} [data-reference="${state.task}"]`)
    await page.waitForFunction(() => document.querySelector('.tasks-detail-title')?.textContent.includes('Review search filters'))
    await page.evaluate(() => window.foxwarmTest.switchToSession('release'))
    await send('Add a note for the team.')
    await idle('Launch recorded.')
    await page.waitForSelector(dot)
    assert.match((await api('GET', '/api/sessions/release/brief')).body.text, /Launch confirmed/)

    const browser = page.browser()
    for (const role of ['reviewer', 'reader']) {
      const scoped = await openAs(fixture, browser, 'synthetic-' + role)
      if (role === 'reviewer') {
        await openMenu(scoped)
        await scoped.click('[data-session-action="brief"]')
      } else await (await scoped.waitForSelector('[data-guest-brief]', { visible: true })).click()
      await scoped.waitForSelector('[data-brief-body]', { timeout: 5000 }).catch(async error => {
        await shot(scoped, `failure-${role}`)
        throw new Error(await scoped.evaluate(() => `${document.visibilityState} ${document.body.innerText.slice(-420)}`), { cause: error })
      })
      assert.equal(await scoped.$(toggle), null)
      assert.equal(await scoped.$eval('[data-brief-body]', el => el.textContent.includes('Launch confirmed')), true)
      assert.equal(await scoped.evaluate(() => document.body.innerText.includes('docs/release.md')), false)
      await shot(scoped, `desktop-en-light-${role}`)
      await scoped.browserContext().close()
    }
    for (const [locale, mode] of [['zh-CN', 'dark'], ['en', 'light']]) {
      const phone = await openAs(fixture, browser, fixture.token, mobile, locale, mode)
      await openMenu(phone)
      const labels = await catalog('sessionPanel', locale)
      assert.ok((await phone.$eval('[data-session-action="brief"]', row => row.textContent)).startsWith(labels.text('sessionPanel.brief')))
      await shot(phone, `phone-${locale}-${mode}-menu`)
      await phone.tap('[data-session-action="brief"]')
      await phone.waitForSelector('[data-brief-sheet] [data-brief-body]')
      assert.equal(await phone.$('[data-session-menu-brief-dot]'), null)
      await shot(phone, `phone-${locale}-${mode}-sheet`)
      assert.equal((await phone.$$('[data-bottom-sheet]')).length, 1)
      await phone.tap('[data-brief-sheet] button:not([data-note-write])')
      await phone.waitForSelector('[data-bottom-sheet]', { hidden: true })
      await phone.browserContext().close()
    }
    const dark = await openAs(fixture, browser, fixture.token, desktop, 'zh-CN', 'dark')
    await dark.waitForSelector(dot)
    await dark.click(toggle)
    await dark.waitForSelector(`${panel} [data-brief-expand]`)
    // A change outside the file tools is picked up on the next read.
    const target = (await api('GET', '/api/sessions/release/brief')).body.codeTarget
    await writeFile(target.resolvedPath, draft(state.task))
    await api('GET', '/api/sessions/release/brief')
    await dark.waitForSelector('[data-brief-below]')
    await shot(dark, 'desktop-zh-dark-panel')
    await dark.browserContext().close()

    assert.equal((await api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    for (const [viewport, locale, mode] of [[desktop, 'zh-CN', 'light'], [mobile, 'en', 'dark']]) {
      const simple = await openAs(fixture, browser, fixture.token, viewport, locale, mode)
      const name = `simple-${viewport.isMobile ? 'phone' : 'desktop'}-${locale}-${mode}`
      await simple.waitForSelector('[data-simple-brief-dot]')
      await shot(simple, `${name}-header`)
      await simple.click('[data-simple-brief]')
      const reader = viewport.isMobile ? '[data-brief-sheet]' : '[data-brief-side]'
      await simple.waitForSelector(`${reader} .foxwarm-code-link`)
      assert.equal(await simple.$('[data-simple-brief-dot]'), null)
      assert.equal(await simple.$('[data-reference]'), null)
      assert.match(await simple.$eval('[data-brief-body]', body => body.textContent), /sessionId=release msg#1/)
      await shot(simple, `${name}-reader`)
      if (viewport.isMobile) await simple.evaluate(() => history.back())
      else await simple.keyboard.press('Escape')
      await simple.waitForSelector(reader, { hidden: true })
      await simple.waitForSelector('[data-simple-brief]')
      await simple.browserContext().close()
    }
    await page.bringToFront()
    await page.evaluate(() => window.foxwarmTest.sendMessage('/session brief --clear'))
    await until(async () => (await api('GET', '/api/sessions/release/brief')).body.state === 'unbound', 'the user cleared the binding')
    assert.equal(await readFile(target.resolvedPath, 'utf8'), draft(state.task))
    await fixture.stop()
  } catch (error) {
    if (page) await shot(page, 'failure').catch(() => {})
    await fixture.retainDiagnostics()
    throw error
  } finally {
    state.resume?.()
    await fixture.cleanup()
    server.closeAllConnections(); server.close()
  }
})
