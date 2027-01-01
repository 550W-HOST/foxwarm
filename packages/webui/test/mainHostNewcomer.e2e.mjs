// What someone new sees in full mode: the short welcome without a scroll button, what the empty
// Management pages are for, a timer's repeat in words and an approval named by what it does.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { functionCall } from './ctlModelCalls.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const COPY = {
  en: { welcome: "Hi, I'm Foxwarm", repeat: 'Weekdays, 8:30 AM', action: 'Run a command', add: 'Allow without asking…', save: 'Approve and stop asking', status: 'Waiting for approval · Run a command', activity: 'No changes in this period.', filtered: 'No changes match these filters.' },
  'zh-CN': { welcome: '你好，我是 Foxwarm', repeat: '工作日 08:30', action: '运行命令', add: '以后直接允许…', save: '批准，以后直接允许', status: '等待审批 · 运行命令', activity: '这段时间没有更改。', filtered: '没有符合筛选条件的更改。' },
}

for (const [locale, copy] of Object.entries(COPY)) test(`first screens in ${locale}`, { timeout: 180000 }, async () => {
  const model = createServer(async (request, response) => {
    for await (const chunk of request) void chunk
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [functionCall('disk', 'exec', { summary: locale === 'en' ? 'Check the free disk space' : '查看各磁盘的剩余空间', command: 'df -h' })], usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  })
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  const fixture = await createHostFixture('newcomer', { onPage: page => page.evaluateOnNewDocument(locale => localStorage.setItem('foxwarm_locale_v1', locale), locale) })
  try {
    await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
    await writeFile(join(fixture.data, 'state/webui.json'), JSON.stringify({ modeChoice: 'pending' }))
    await fixture.start()
    const chosen = await fixture.api('POST', '/api/webui/settings', { mode: 'full', locale })
    assert.equal(chosen.body.firstSessionId, 'main', JSON.stringify(chosen.body))
    const page = await fixture.openApp()
    page.on('dialog', dialog => { void dialog.accept() })
    await page.setViewport({ width: 1440, height: 900 })
    const shot = async name => {
      if (!shots) return
      await mkdir(shots, { recursive: true })
      await page.screenshot({ path: join(shots, `${locale}-${name}.png`), captureBeyondViewport: false })
    }
    const bottomButton = () => page.$('[data-chat-scroll-button="bottom"]').then(Boolean)

    await page.goto('about:blank')
    await page.goto(fixture.origin + '/#tab/chat:main')
    await waitForWebUiReady(page)
    await page.waitForFunction(text => document.querySelector('.foxwarm-chat-messages')?.textContent.includes(text), {}, copy.welcome)
    await sleep(700)
    await shot('welcome')
    const text = await page.$eval('.foxwarm-chat-messages', element => element.textContent)
    assert.doesNotMatch(text, /Session|会话|Agent|Node|节点|MCP/)
    assert.equal(await bottomButton(), false, 'nothing lies below a welcome that fits')
    // In a view it doesn't fit, its end is one click away; the button goes again with the overflow.
    await page.setViewport({ width: 1440, height: 420 })
    await until(bottomButton, 'the button for the hidden end')
    await page.setViewport({ width: 1440, height: 900 })
    await until(async () => !await bottomButton(), 'no button once it fits again')

    await page.click('[data-sidebar-nav="management"]')
    const section = async (name, ready) => {
      await chooseManagementSection(page, name)
      await page.waitForSelector(ready, { visible: true })
      await sleep(300)
      await shot(name)
      return page.$eval(ready, element => element.innerText)
    }
    assert.match(await section('tasks', '[data-tasks-empty]'), /hands work to another|交给另一个会话/)
    assert.match(await section('proposals', '[data-proposals-empty]'), /changes to memory and skills|对记忆和技能的修改建议/)
    assert.match(await section('authorization', '[data-authorization-hint]'), /tell an Agent|直接告诉 Agent/)
    await until(async () => (await section('activity', '[data-activity-list]')).includes(copy.activity), 'unfiltered activity')
    await page.type('[data-system-activity] input[type="search"]', 'nothing-like-this')
    await until(async () => (await page.$eval('[data-activity-list]', element => element.innerText)).includes(copy.filtered), 'filtered activity')

    for (const [cron, message] of [['30 8 * * 1-5', locale === 'en' ? 'What is new in the topics I follow?' : '搜索关注的内容，告诉我有什么新变化'], ['0 9,18 * * *', locale === 'en' ? 'Check the backups' : '检查备份']])
      assert.ok((await fixture.api('POST', '/api/timers', { sessionId: 'main', message, cron })).status < 300)
    await chooseManagementSection(page, 'timers')
    await page.waitForFunction(text => document.querySelector('[data-management-section-content="timers"]')?.innerText.includes(text), {}, copy.repeat)
    const timers = () => page.$eval('[data-management-section-content="timers"]', element => element.innerText)
    await page.evaluate(text => [...document.querySelectorAll('[data-management-section-content="timers"] button')].find(row => row.innerText.includes(text)).click(), copy.repeat)
    await page.waitForFunction(() => document.querySelector('[data-management-section-content="timers"]').innerText.includes('30 8 * * 1-5'))
    await sleep(300)
    await shot('timers')
    assert.match(await timers(), /0 9,18 \* \* \*/)

    await writeFile(join(fixture.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-exec\n    action: ask\n    op: env.exec\n')
    await page.evaluate(() => { location.hash = '#tab/chat:main' })
    assert.ok((await fixture.api('POST', '/api/sessions/main/message', { text: locale === 'en' ? 'How much disk space is left?' : '看看硬盘还剩多少空间' })).status < 300)
    await page.waitForSelector('[data-approval-form] [data-rule-add]:enabled', { visible: true })
    // The chat was left at the welcome's start, so it isn't following; the card now covers its end.
    await until(bottomButton, 'the button for rows under the approval card')
    await page.click('[data-chat-scroll-button="bottom"]')
    await until(async () => !await bottomButton(), 'following again')
    await sleep(700)
    await shot('approval')
    const form = await page.$eval('[data-approval-form]', element => ({
      action: element.querySelector('[data-approval-action]')?.textContent, tool: element.querySelector('[data-approval-tool]')?.textContent,
      command: element.querySelector('[data-approval-command]')?.textContent, text: element.innerText, add: element.querySelector('[data-rule-add]').textContent,
    }))
    assert.deepEqual({ ...form, text: undefined }, { action: copy.action, tool: 'exec', command: 'df -h', add: copy.add, text: undefined })
    assert.match(form.text, /master[\s\S]*confirm-exec/)
    assert.ok((await page.evaluate(() => document.body.innerText)).includes(copy.status))
    await page.click('[data-rule-add]')
    await page.waitForSelector('[data-rule-save]:enabled', { visible: true })
    await sleep(300)
    await shot('approval-allow')
    assert.equal(await page.$eval('[data-rule-save]', element => element.textContent), copy.save)
  } finally {
    await fixture.cleanup()
    model.closeAllConnections(); model.close()
  }
})
