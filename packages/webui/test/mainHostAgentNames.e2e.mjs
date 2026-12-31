// Original App with an owned normal Main: Agent display names and descriptions travel through the
// Agent API, name the Agent in Sidebar tags, Agent group headers, the New session picker and
// System › Agents, and a child row of another Agent's Session carries that Agent's tag.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes zh-CN screenshots of those surfaces.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'

const options = { env: {} }
const host = await createHostFixture('agent-names', options)
options.cwd = host.root
const errors = []
const screenshots = screenshotDir(import.meta.url)
await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} } }))
// No turn runs here; the provider only completes Setup.
await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'], contextLimit: 100000 } } }))
await mkdir(join(host.work, 'memory'), { recursive: true }); await writeFile(join(host.work, 'memory/ONBOOT.md'), ' \n')

let page
const row = id => `[data-session-id="${id}"]`
const tag = id => `${row(id)} [data-session-agent-tag]`
const text = selector => page.$eval(selector, element => element.textContent.trim())
// Replaces a field's text the way typing would, through the input event React listens to.
const fill = (selector, value) => page.$eval(selector, (element, value) => {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
}, value)
const agents = async () => (await host.api('GET', '/api/agents')).body.agents
const agent = async id => (await agents()).find(item => item.id === id)
async function session(agentId, sessionId, parentSessionId) {
  const created = await host.api('POST', '/api/sessions', { agentId, sessionId, ...(parentSessionId ? { parentSessionId } : {}) })
  assert.equal(created.status, 200, JSON.stringify(created))
  return created.body.sessionId
}
async function shoot(name, selector) {
  if (!screenshots) return
  await mkdir(screenshots, { recursive: true })
  // A clip of the current viewport: capturing beyond it resizes the page, which remounts the
  // System detail pane and resets an unsaved draft.
  const { x, y, width, height } = await page.$eval(selector, element => { const box = element.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: Math.min(box.height, innerHeight - box.y) } })
  await page.screenshot({ path: join(screenshots, name), clip: { x, y, width, height }, captureBeyondViewport: false })
}

before(async () => {
  await host.start()
  for (const [agentId, displayName, description] of [
    ['coord', '开发协调', '组织功能开发、审查与合并。'],
    ['evals', '模型评测', '运行模型评测任务并汇总结果。\n每次评测记录模型、数据集和得分。'],
  ]) {
    const created = await host.api('POST', '/api/agents', { agentId, displayName, description })
    assert.equal(created.status, 201, JSON.stringify(created))
  }
  const parent = await session('coord', 'eval-host')
  await session('evals', 'runner', parent)
  await session('coord', 'helper', parent)
  await session('evals', 'notes')
  // A top-level title that doesn't start with `evals/` carries the tag.
  assert.equal((await host.api('POST', '/api/sessions/' + encodeURIComponent('evals/notes') + '/name', { name: '评测笔记' })).status, 200)
  assert.equal((await host.api('POST', `/api/sessions/${encodeURIComponent(parent)}/pin`, { pinned: true })).status, 200)
  page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1280, height: 900 })
  await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
  await page.reload({ waitUntil: 'networkidle0' })
  await page.waitForSelector(row('coord/eval-host'))
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), 'evals/runner')
  await page.waitForSelector(row('evals/runner'))
})
after(async () => {
  try { if (page) await host.stop() } finally { await host.cleanup() }
})

test('the Agent API stores, returns and clears the display name and description', async () => {
  assert.deepEqual((({ displayName, description }) => ({ displayName, description }))(await agent('evals')), { displayName: '模型评测', description: '运行模型评测任务并汇总结果。\n每次评测记录模型、数据集和得分。' })
  assert.equal((await agent('main')).displayName, null)
  const rejected = await host.api('PUT', '/api/agents/evals', { displayName: 'Two\nlines', defaultCwd: '/tmp' })
  assert.equal(rejected.status, 400)
  // A rejected name leaves the other fields of the request unapplied too.
  assert.equal((await agent('evals')).defaultCwd, null)
  const updated = await host.api('PUT', '/api/agents/main', { displayName: '  主 Agent  ' })
  assert.equal(updated.status, 200, JSON.stringify(updated))
  assert.equal(updated.body.agent.displayName, '主 Agent')
  assert.equal((await host.api('PUT', '/api/agents/main', { displayName: '' })).status, 200)
  assert.equal((await agent('main')).displayName, null)
})

test('a child of another Agent\'s Session carries its Agent tag and a same-Agent child does not', async () => {
  await until(() => page.$(tag('evals/runner')), 'cross-Agent child tag')
  assert.equal(await text(tag('evals/runner')), '模型评测')
  assert.equal(await page.$eval(tag('evals/runner'), element => element.dataset.sessionAgentTag), 'evals')
  assert.match(await page.$eval(tag('evals/runner'), element => element.title), /evals/)
  await page.waitForSelector(row('coord/helper'))
  assert.equal(await page.$(tag('coord/helper')), null)
  // The pinned parent and Agent main Sessions keep the top-level rule.
  assert.equal(await page.$(tag('coord/eval-host')), null)
  assert.equal(await page.$(tag('coord/main')), null)
  assert.equal(await text(tag('evals/notes')), '模型评测')
  await shoot('sidebar-agent-tags.png', '.foxwarm-sidebar-frame')
})

test('Agent group headers use the display name, with the ID when several share it', async () => {
  for (const agentId of ['shop', 'shop-2']) assert.equal((await host.api('POST', '/api/agents', { agentId, displayName: '网店' })).status, 201)
  await page.evaluate(() => localStorage.setItem('foxwarm_session_list_grouping_v1', 'agent'))
  await page.reload({ waitUntil: 'networkidle0' })
  await page.waitForSelector('[data-session-group="evals"] [data-session-group-label]')
  assert.equal(await text('[data-session-group="evals"] [data-session-group-label]'), '模型评测')
  assert.equal(await text('[data-session-group="coord"] [data-session-group-label]'), '开发协调')
  for (const id of ['shop', 'shop-2']) assert.equal(await text(`[data-session-group="${id}"] [data-session-group-label]`), `网店 (${id})`)
  // Rows inside an Agent group carry no tag; the Pinned section above the groups keeps its tags.
  await page.waitForSelector('[data-session-group="evals"] ' + row('evals/notes'))
  assert.equal(await page.$(tag('evals/notes')), null)
  await until(() => page.$(tag('evals/runner')), 'pinned cross-Agent child tag while grouped')
  await shoot('sidebar-agent-groups.png', '.foxwarm-sidebar-frame')
  await page.evaluate(() => localStorage.setItem('foxwarm_session_list_grouping_v1', 'none'))
  await page.reload({ waitUntil: 'networkidle0' })
  await page.waitForSelector(row('coord/eval-host'))
})

test('an unnamed main Session is titled with its Agent\'s name, and nothing is stored', async () => {
  const main = row('coord/main'), title = () => text(`${main} [data-session-title]`)
  const tab = () => page.$$eval('[role="tab"]', tabs => tabs.map(item => item.textContent.trim()))
  const stored = async () => (await host.api('GET', '/api/session-list/search?q=coord%2Fmain&limit=5')).body.sessions.find(item => item.id === 'coord/main').displayName ?? null
  await page.waitForSelector(main)
  assert.equal(await title(), '开发协调')
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), 'coord/main')
  await until(async () => (await tab()).includes('开发协调'), 'the tab')
  // The ID stays in the Chat header.
  assert.match(await text('[data-chat-session-id="coord/main"]'), /coord\/main/)
  assert.equal(await stored(), null)
  await shoot('sidebar-main-session.png', '.foxwarm-sidebar-frame')
  // Its own name comes first, and without one the Agent's shows again and follows a change.
  const rename = async name => assert.equal((await host.api('POST', '/api/sessions/coord%2Fmain/name', { name })).status, 200)
  await rename('导航改版')
  await until(async () => await title() === '导航改版' && (await tab()).includes('导航改版'), 'its own name')
  await rename('')
  await until(async () => await title() === '开发协调', 'the Agent\'s name again')
  assert.equal((await host.api('PUT', '/api/agents/coord', { displayName: '开发统筹' })).status, 200)
  await page.evaluate(() => window.dispatchEvent(new Event('foxwarm:agents-changed')))
  await until(async () => await title() === '开发统筹' && (await tab()).includes('开发统筹'), 'a changed Agent name')
  assert.equal((await host.api('PUT', '/api/agents/coord', { displayName: '开发协调' })).status, 200)
  await page.evaluate(() => window.dispatchEvent(new Event('foxwarm:agents-changed')))
  await until(async () => await title() === '开发协调', 'the first name')
})

test('the New session picker names Agents by display name and shows the chosen Agent\'s description', async () => {
  await page.click('.foxwarm-sidebar-frame button[aria-haspopup="dialog"][aria-label="新建会话"]')
  await page.waitForSelector('[data-creation-agent="evals"]')
  assert.equal(await text('[data-creation-agent="evals"]'), '模型评测')
  assert.equal(await text('[data-creation-agent="main"]'), 'main')
  await page.click('[data-creation-agent="evals"]')
  await page.waitForSelector('[data-creation-agent-description]')
  assert.equal(await page.$eval('[data-creation-agent-description]', element => element.innerText.trim()), '运行模型评测任务并汇总结果。\n每次评测记录模型、数据集和得分。')
  await page.click('[data-creation-agent="main"]')
  await page.waitForFunction(() => !document.querySelector('[data-creation-agent-description]'))
  await page.click('[data-creation-agent="evals"]')
  await page.waitForSelector('[data-creation-agent-description]')
  await shoot('new-session-picker.png', 'form[role="dialog"]')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('form[role="dialog"]'))
})

test('New session reads the Agents again when it opens, and tells apart those with one name', async () => {
  const twins = async list => (await page.$$eval(list, items => items.map(item => item.textContent))).filter(name => name.startsWith('官网'))
  const open = () => page.click('.foxwarm-sidebar-frame button[aria-haspopup="dialog"][aria-label="新建会话"]')
  const add = async agentId => assert.equal((await host.api('POST', '/api/agents', { agentId, displayName: '官网' })).status, 201)
  await add('site')
  await open()
  await page.waitForSelector('[data-creation-agent="site"]')
  assert.deepEqual(await twins('[data-creation-agent]'), ['官网'])
  assert.equal(await page.$('[data-creation-explained]'), null, 'with several Agents nothing is explained')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('form[role="dialog"]'))
  await add('site-2')
  // A new name elsewhere shows nowhere until the Agents are read again.
  assert.equal((await host.api('PUT', '/api/agents/coord', { displayName: '开发组' })).status, 200)
  await open()
  await page.waitForSelector('[data-creation-agent="site-2"] [data-creation-agent-id]')
  await until(async () => await text('[data-creation-agent="coord"]') === '开发组', 'the new name')
  assert.deepEqual((await twins('[data-creation-agent]')).sort(), ['官网site', '官网site-2'])
  assert.equal(await page.$('[data-creation-agent="evals"] [data-creation-agent-id]'), null)
  await page.keyboard.press('Escape')
  await page.evaluate(() => { location.hash = 'agents' })
  await chooseManagementSection(page, 'agents')
  await page.waitForSelector('[data-architecture-agent-id="site-2"] [data-agent-row-id]')
  assert.equal(await page.$('[data-architecture-agent-id="evals"] [data-agent-row-id]'), null)
})

test('a Session of an Agent nobody listed yet brings its name', async () => {
  assert.equal((await host.api('POST', '/api/agents', { agentId: 'cafe', displayName: '咖啡店' })).status, 201)
  await until(async () => (await page.$(row('cafe/main'))) && await text(`${row('cafe/main')} [data-session-title]`) === '咖啡店', 'the new Agent in the Sidebar')
})

test('System › Agents edits the display name and description and the Sidebar follows', async () => {
  await page.evaluate(() => { location.hash = 'agents' })
  await chooseManagementSection(page, 'agents')
  await page.waitForSelector('[data-architecture-agent-id="evals"]')
  assert.equal(await text('[data-architecture-agent-id="evals"] [data-agent-name]'), '模型评测')
  // (The New session picker's names are checked from the Sidebar above; Agents' header offers New agent.)
  await page.click('[data-architecture-agent-id="evals"]')
  await page.waitForSelector('[data-agent-inspector-id]')
  assert.equal(await text('[data-agent-inspector-name]'), '模型评测')
  assert.equal(await text('[data-agent-inspector-id]'), 'evals')
  assert.match(await text('[data-agent-inspector-description]'), /汇总结果/)
  await page.click('[data-agent-tab="settings"]')
  await page.waitForSelector('[data-agent-display-name]')
  assert.equal(await page.$eval('[data-agent-display-name]', element => element.value), '模型评测')
  await fill('[data-agent-display-name]', '评测运行')
  await fill('[data-agent-description]', '运行评测并比较模型。')
  await page.waitForSelector('[data-agent-settings-bar] [data-save-bar-save]:not([disabled])')
  await shoot('system-agents-editor.png', '[data-architecture-agent-inspector-id="evals"]')
  // Bringing a field into view must leave it above the sticky bar, including when dirty.
  for (const selector of ['[data-agent-default-node]', '[data-agent-default-cwd]']) {
    const visible = await page.$eval(selector, field => {
      field.scrollIntoView({ block: 'nearest' })
      const bar = document.querySelector('[data-agent-settings-bar]')
      return field.getBoundingClientRect().bottom <= bar.getBoundingClientRect().top
    })
    assert.ok(visible, `${selector} is above the save bar`)
  }
  await page.click('[data-agent-settings-bar] [data-save-bar-save]')
  // The inspector shows the name once the PUT and the following registry reload are done.
  await page.waitForFunction(() => document.querySelector('[data-agent-inspector-name]')?.textContent.trim() === '评测运行')
  const saved = await agent('evals')
  assert.equal(saved.displayName, '评测运行')
  assert.equal(saved.description, '运行评测并比较模型。')
  await until(async () => (await page.$(tag('evals/runner'))) && (await text(tag('evals/runner'))) === '评测运行', 'Sidebar tag follows the saved name')
  await shoot('system-agents-saved.png', '[data-architecture-agent-inspector-id="evals"]')
  assert.deepEqual(errors, [])
})
