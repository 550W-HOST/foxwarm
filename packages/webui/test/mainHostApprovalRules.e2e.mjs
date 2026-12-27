// Save a rule from an actual pending call, revoke it and verify the separate save-failure outcome.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'

const locale = process.env.FOXWARM_SCREENSHOT_LOCALE || 'en'
const mode = process.env.FOXWARM_SCREENSHOT_MODE || 'light'
const phone = process.env.FOXWARM_SCREENSHOT_PHONE === '1'
const shots = process.env.FOXWARM_SCREENSHOT_DIR

test('an administrator can add and revoke an approval rule, and sees a failed save after the call resumes', async () => {
  const host = await createHostFixture('approval-rules', {
    onPage: page => page.evaluateOnNewDocument((locale, colorMode) => {
      localStorage.setItem('foxwarm_locale_v1', locale)
      localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode }))
    }, locale, mode),
  })
  const model = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input
    const id = JSON.stringify(input).includes('Check again.') ? 'again' : 'first'
    const done = input.some(row => row.type === 'function_call_output' && row.call_id === id)
    const output = done ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Done: ${id}` }] }]
      : [{ type: 'function_call', call_id: id, name: 'exec', arguments: JSON.stringify({ summary: locale === 'zh-CN' ? '检查网站构建所用的 Node.js 版本' : 'Check the Node.js version for the website build', command: 'node --version' }) }]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  })
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  let page
  try {
    await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
    await writeFile(join(host.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-exec\n    action: ask\n    op: env.exec\n')
    await host.start()
    const sessionId = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'website' })).body.sessionId
    const route = '/api/sessions/' + encodeURIComponent(sessionId)
    const list = async () => (await host.api('GET', '/api/setup/authorization/approval-rules')).body.rules
    page = await host.openApp()
    await page.setViewport(phone ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1440, height: 900 })
    const capture = async name => {
      if (!shots) return
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      await page.screenshot({ path: join(shots, `${locale}-${mode}-${phone ? 'phone' : 'desktop'}-${name}.png`), captureBeyondViewport: false })
    }
    const ask = async text => {
      await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
      await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
      assert((await host.api('POST', route + '/message', { text })).status < 300)
      await page.waitForSelector('[data-rule-add]', { visible: true })
      await page.click('[data-rule-add]')
      await page.waitForSelector('[data-rule-save]', { visible: true })
    }
    await ask(locale === 'zh-CN' ? '帮我看看构建网站用的 Node.js 是哪个版本。' : 'Check the Node.js version for the website build.')
    assert(await page.$('[data-approval-rule-form] input[value="command"]:checked'))
    assert(await page.$('[data-rule-scope="session"][aria-pressed="true"]'))
    assert(await page.$('[data-rule-duration="hour"][aria-pressed="true"]'))
    await capture('choose')
    const info = '[data-approval-rule-form] button[aria-expanded]'
    const bubble = phone ? '[data-usage-popover]' : '[data-tooltip-bubble]'
    if (phone) await page.tap(info); else await page.hover(info)
    await page.waitForSelector(bubble, { visible: true })
    await capture('info')
    await page.keyboard.press('Escape')
    await page.waitForSelector(bubble, { hidden: true })
    if (!phone) {
      await page.focus('[data-approval-rule-form] input:checked')
      await page.keyboard.press('Tab')
      await page.waitForSelector(bubble, { visible: true })
      await page.keyboard.press('Escape')
    }
    await page.click('[data-rule-scope="agent"]')
    await page.click('[data-rule-duration="always"]')
    await page.click('[data-rule-save]')
    await until(async () => (await list()).length === 1, 'rule saved')
    const [rule] = await list()
    assert.equal(rule.scope, 'agent')
    assert.equal(rule.expiresAt ?? null, null)
    assert.equal(rule.match.command, 'node --version')
    await page.waitForFunction(() => document.body.innerText.includes('Done: first'))
    await page.evaluate(() => { location.hash = 'setup' })
    await chooseManagementSection(page, 'authorization')
    await page.waitForSelector('[data-authorization-view="rules"]', { visible: true })
    await page.click('[data-authorization-view="rules"]')
    await page.waitForSelector('[data-rule-revoke]', { visible: true })
    await page.click('[data-approval-rules] summary')
    await capture('list')
    await page.click('[data-rule-revoke]')
    await page.waitForSelector('[data-confirm-dialog-confirm]')
    await page.click('[data-confirm-dialog-confirm]')
    await page.waitForSelector('[data-approval-rules] [data-empty-state]')
    assert.deepEqual(await list(), [])
    const path = join(host.data, 'state/approval-rules.json')
    await rm(path); await mkdir(path)
    await ask('Check again.')
    await page.click('[data-rule-save]')
    await page.waitForFunction(() => document.body.innerText.includes('Done: again'))
    assert.match(await page.$eval('[role="alert"]', item => item.innerText), /could not be saved|未能保存规则/)
    assert.equal(await page.$('[data-rule-save]'), null)
  } finally {
    try { if (page) await host.stop() } finally { await host.cleanup(); await new Promise(done => model.close(done)) }
  }
})
