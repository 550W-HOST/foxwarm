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
  let continueSequence
  const nextCall = new Promise(resolve => { continueSequence = resolve })
  const model = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input
    const text = JSON.stringify(input)
    const sequential = text.includes('Check sequence.')
    const id = sequential ? (input.some(row => row.call_id === 'one' && row.type === 'function_call_output') ? 'two' : 'one')
      : ['batch', 'child', 'parent', 'again'].find(label => text.includes(`Check ${label}.`)) ?? 'first'
    if (id === 'two') await nextCall
    const done = input.some(row => row.type === 'function_call_output' && row.call_id === id)
    const output = done ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Done: ${id}` }] }]
      : (id === 'batch' ? ['node --version', 'npm --version', 'git --version'] : ['node --version']).map((command, i) => ({
          type: 'function_call', call_id: i ? `${id}-${i}` : id, name: 'exec',
          arguments: JSON.stringify({ summary: locale === 'zh-CN' ? '检查网站构建所用的工具版本' : 'Check the tool version for the website build', command }),
        }))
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
      await page.waitForSelector('[data-rule-add]:enabled', { visible: true })
      await page.click('[data-rule-add]')
      // Opening the form can put Save directly under the pointer that opened it.
      await page.waitForSelector('[data-rule-save]:disabled', { visible: true })
      await page.click('[data-rule-save]')
      await page.waitForSelector('[data-rule-save]:enabled', { visible: true })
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
    await page.click('[data-rule-source]')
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
    const create = async (name, parentSessionId) => (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: name, parentSessionId })).body.sessionId
    const go = async id => {
      await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
      await page.waitForFunction(id => [...document.querySelectorAll('.foxwarm-chat-root')].some(e => e.dataset.chatSessionId === id && e.getClientRects().length), {}, id)
    }
    const batch = await create('batch')
    await go(batch)
    await go(sessionId)
    await page.waitForSelector('[role="alert"] button', { visible: true })
    await page.click('[role="alert"] button')
    await rm(path, { recursive: true })
    const api = (id, suffix, body) => host.api(body ? 'POST' : 'GET', `/api/sessions/${encodeURIComponent(id)}/${suffix}`, body)
    const approve = '[data-approval-decision="approve"]'
    const sequence = await create('sequence')
    await go(sequence)
    await api(sequence, 'message', { text: 'Check sequence.' })
    await page.waitForSelector(`${approve}:enabled`)
    await page.click(approve)
    await page.waitForSelector('[data-approval-form]', { hidden: true })
    continueSequence()
    await page.waitForSelector(`${approve}:disabled`, { visible: true })
    await page.click(approve)
    await page.waitForSelector(`${approve}:enabled`)
    assert.deepEqual((await api(sequence, 'questions')).body.approvals.map(a => a.status), ['approved', 'pending'])
    await page.click(approve)
    await go(batch)
    await api(batch, 'message', { text: 'Check batch.' })
    await page.waitForFunction(() => document.querySelectorAll('[data-dock-item="approval"]').length === 3)
    // A second click where the previous primary button stood must not approve the next call.
    await page.waitForSelector(`${approve}:enabled`)
    const first = await page.$eval('[data-approval-form]', el => el.dataset.approvalForm)
    const box = await (await page.$(approve)).boundingBox()
    const click = () => page.mouse.click(box.x + box.width - 15, box.y + box.height / 2)
    await click()
    await page.waitForFunction(id => document.querySelector('[data-approval-form]')?.dataset.approvalForm !== id && document.querySelector('[data-approval-form]'), {}, first)
    assert(await page.$(`${approve}:disabled`))
    await click()
    await page.waitForSelector(`${approve}:enabled`)
    assert.equal((await api(batch, 'questions')).body.approvals.filter(a => a.status === 'pending').length, 2)
    // A decision on another client leaves an acknowledgement in place of the open form.
    await page.click('[data-rule-add]')
    await page.waitForSelector('[data-rule-save]')
    const second = await page.$eval('[data-approval-form]', el => el.dataset.approvalForm)
    await api(batch, `approvals/${second}`, { decision: 'approve' })
    await page.waitForSelector('[data-approval-settled]')
    assert.equal(await page.$(approve), null)
    await capture('settled')
    await page.click('[data-approval-settled] button')
    await page.waitForSelector('[data-approval-decision="reject"]:enabled')
    await page.click('[data-approval-decision="reject"]')

    // A topic's own new request sorts ahead of its child's open rule form.
    const parent = await create('topic')
    const child = await create('build', parent)
    await go(parent)
    await host.api('POST', '/api/webui/settings', { mode: 'simple' })
    await page.evaluate(id => localStorage.setItem('foxwarm_simple_topic_v1', id), parent)
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector(`[data-simple-app] .foxwarm-chat-root[data-chat-session-id="${parent}"]`)
    await api(child, 'message', { text: 'Check child.' })
    await page.waitForSelector('[data-rule-add]', { visible: true })
    await page.click('[data-rule-add]')
    await page.waitForSelector('[data-rule-duration="always"]')
    await page.click('[data-rule-duration="always"]')
    await api(parent, 'message', { text: 'Check parent.' })
    await page.waitForFunction(() => document.querySelectorAll('[data-dock-item="approval"]').length === 2)
    assert.equal(await page.$eval('[data-dock-item][aria-selected=true]', el => el.dataset.dockItemSession), child)
    assert(await page.$('[data-rule-duration="always"][aria-pressed=true]'))
    await capture('pinned')
  } finally {
    try { if (page) await host.stop() } finally { await host.cleanup(); await new Promise(done => model.close(done)) }
  }
})
