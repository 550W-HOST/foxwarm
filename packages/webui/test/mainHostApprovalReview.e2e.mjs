// What a person reviews before approving, on a real Main: written files as code and edits and patches
// as diffs from the pending call, tabs that name each request, buttons that stay in view on a phone,
// and the way from an approval that added a rule to that rule after a reload. Also the editors around
// it: installation rules that reach the Agent's Rules tab, inserted examples and the read-only preset.
// FOXWARM_SCREENSHOT_DIR=<dir> writes screenshots; FOXWARM_SCREENSHOT_LOCALE / _MODE choose their look.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { functionCall } from './ctlModelCalls.mjs'
import { chooseSelectOption } from './selectDriver.mjs'
import { screenshotDir } from './screenshots.mjs'

const locale = process.env.FOXWARM_SCREENSHOT_LOCALE || 'en'
const mode = process.env.FOXWARM_SCREENSHOT_MODE || 'light'
const shots = screenshotDir(import.meta.url)
const host = await createHostFixture('approval-review', {
  onPage: page => page.evaluateOnNewDocument((locale, colorMode) => {
    localStorage.setItem('foxwarm_locale_v1', locale)
    localStorage.setItem('foxwarm_theme_selection_v3', JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode }))
  }, locale, mode),
})
const source = Array.from({ length: 90 }, (_, index) => `export const rate${index} = ${index}`).join('\n')
// Beyond what a pending record stores, so the review loads the full arguments.
const large = Array.from({ length: 900 }, (_, index) => `const generated${index} = ${index}`).join('\n')
const command = (id, command, summary) => functionCall(id, 'exec', { command, summary })
const scripts = {
  edit: [functionCall('edit', 'edit', { filePath: 'refunds.js', oldText: "if (cents > total) throw new RangeError('refund exceeds total')", newText: "if (cents < 0) throw new RangeError('refund is negative')\nif (cents > total) throw new RangeError('refund exceeds total')" })],
  patch: [functionCall('patch', 'edit', { apply_patch: '*** Begin Patch\n*** Add File: docs/refunds.md\n+# Refunds\n*** Update File: refunds.js\n@@\n-export const fee = 1\n+export const fee = 2\n*** End Patch' })],
  long: [functionCall('long', 'write', { filePath: 'rates.js', content: source })],
  large: [functionCall('large', 'write', { filePath: 'generated.js', content: large })],
  deletes: [functionCall('deletes', 'edit', { apply_patch: `*** Begin Patch\n*** Add File: new.js\n${source.replace(/^/gm, '+')}\n*** Delete File: refunds.js\n*** End Patch` })],
  bigDeletes: [functionCall('bigDeletes', 'edit', { apply_patch: `*** Begin Patch\n*** Add File: big.js\n${large.replace(/^/gm, '+')}\n*** Delete File: spare.js\n*** End Patch` })],
  bare: [functionCall('bare', 'edit', { apply_patch: '\n  *** Delete File: old  name.txt\n*** Delete File: a\u2028b.txt\n*** Add File: c.txt\n+added' })],
  empty: [functionCall('empty', 'write', { filePath: 'refunds.js', content: '', overwrite: true })],
  replaces: [functionCall('replaces', 'edit', { filePath: 'refunds.js', edits: [{ oldText: 'cents', newText: 'amount', replaceAll: true }, { oldText: 'rewritten', newText: 'changed' }] })],
  many: [
    command('many-1', 'git log --oneline -8', locale === 'en' ? 'Show the last 8 commits' : '查看最近 8 条提交'),
    command('many-2', 'npm test', locale === 'en' ? 'Run the tests' : '运行测试'),
    command('many-3', 'git status --short', locale === 'en' ? 'Show changed files' : '查看改动的文件'),
    command('many-4', 'ls -R src', locale === 'en' ? 'List the source files' : '列出源码文件'),
  ],
  reader: [functionCall('own-notes', 'read', { filePath: 'notes.txt' }), functionCall('state', 'read', { filePath: join(host.data, 'state/models.yaml') }), functionCall('run', 'exec', { command: 'pwd' }),
    functionCall('settings', 'ctl', { command: 'config set tool-rules candidate.yaml' }),
    functionCall('nested', 'run_script', { summary: 'Try the same from a script', code: `out = []
for name, args in [("read", {"filePath": "notes.txt"}), ("exec", {"command": "pwd"}), ("ctl", {"command": "config set tool-rules candidate.yaml"}), ("write_memory", {"filePath": "notes.md", "content": "x"})]:\n    try:\n        out.append(str(call_tool(name, args)))\n    except Exception as error:\n        out.append("REFUSED " + str(error))\nreturn out` })],
}
const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  const input = JSON.parse(raw).input
  const key = [...JSON.stringify(input.filter(row => row.role === 'user')).matchAll(/\[(\w+)\]/g)].at(-1)?.[1]
  const calls = scripts[key] || []
  const done = calls.every(call => input.some(row => row.type === 'function_call_output' && row.call_id === call.call_id))
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: done ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'DONE-' + key }] }] : calls, usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n\n')
})

const approve = '[data-approval-decision="approve"]'
const text = selector => page.$eval(selector, element => element.innerText)
const visible = selector => page.waitForSelector(selector, { visible: true })
const history = async id => (await host.api('GET', `/api/sessions/${encodeURIComponent(id)}/history`)).body.messages.flatMap(message => message.parts || [])
let page, session

async function shoot(name) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.screenshot({ path: join(shots, `${locale}-${mode}-${name}.png`), captureBeyondViewport: false })
}
async function go(id = session) {
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForFunction(id => [...document.querySelectorAll('.foxwarm-chat-root')].some(root => root.dataset.chatSessionId === id && root.getClientRects().length), {}, id)
}
async function create(name) {
  session = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: name })).body.sessionId
  await go()
}
async function send(key, message = 'Go on') {
  assert.equal((await host.api('POST', `/api/sessions/${encodeURIComponent(session)}/message`, { text: `${message} [${key}]` })).status, 202)
}
const finished = key => until(async () => (await history(session)).some(part => part.text === 'DONE-' + key), key + ' finished')
async function decide(selector = approve) {
  await visible(selector + ':enabled')
  await page.click(selector)
}
/** The buttons are inside the card's visible part, and nothing covers them. */
const buttonsInView = () => page.evaluate(() => ['approve', 'reject'].every(name => {
  const button = document.querySelector(`[data-approval-decision="${name}"]`), box = button.getBoundingClientRect()
  const body = document.querySelector('[data-question-dock-body]').getBoundingClientRect()
  // The request must not show through under the buttons.
  if (Math.abs(document.querySelector('[data-approval-actions]').getBoundingClientRect().bottom - body.bottom) > 1) return false
  return box.top >= body.top && box.bottom <= body.bottom && button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
}))

before(async () => {
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
  await writeFile(join(host.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-changes\n    agent: main\n    action: ask\n    op: [env.exec, env.write]\n')
  await writeFile(join(host.work, 'refunds.js'), "export const fee = 1\nif (cents > total) throw new RangeError('refund exceeds total')\n")
  await host.start()
  page = await host.openApp()
  await page.setViewport({ width: 1440, height: 900 })
})
after(async () => {
  try { if (page) await host.stop() } finally { await host.cleanup(); model.close() }
})

test('an edit is reviewed as a diff of the call, whatever the file holds by then', async () => {
  await create('partial-refunds')
  assert.equal((await host.api('POST', `/api/sessions/${encodeURIComponent(session)}/name`, { name: 'Partial refunds' })).status, 200)
  await send('edit')
  await visible('[data-approval-change]')
  await writeFile(join(host.work, 'refunds.js'), "// rewritten meanwhile\nif (cents > total) throw new RangeError('refund exceeds total')\n")
  const change = await text('[data-approval-change]')
  assert.match(change, /refund is negative/)
  assert.doesNotMatch(change, /\\n|"oldText"|meanwhile/)
  assert.equal(await page.$('[data-approval-args]'), null)
  await shoot('edit')
  await page.click('[data-approval-raw]')
  assert.equal(JSON.parse(await text('[data-approval-args]')).filePath, 'refunds.js')
  await page.click('[data-approval-raw]')
})

test('approving with a rule says so in the conversation and leads to the rule, also after a reload', async () => {
  await decide('[data-rule-add]')
  await decide('[data-rule-save]')
  await finished('edit')
  const [rule] = (await host.api('GET', '/api/setup/authorization/approval-rules')).body.rules
  const stored = (await history(session)).find(part => part.functionResponse?.__meta?.approval).functionResponse.__meta.approval
  assert.equal(stored.ruleId, rule.id)
  await page.evaluate(() => localStorage.setItem('foxwarm_timeline_view_v1', 'detailed'))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await go()
  const link = `[data-approval-rule-link="${rule.id}"]`
  await page.waitForSelector(link)
  await page.$eval(link, element => element.scrollIntoView({ block: 'center' }))
  await shoot('approved-with-rule')
  await page.$eval(link, element => element.click())
  const row = `[data-rule-row="${rule.id}"]`
  await visible(row)
  await page.waitForFunction(row => document.querySelector(row).querySelector('[data-rule-source]').getAttribute('aria-expanded') === 'true', {}, row)
  const scope = `${row} a[href="#session/${encodeURIComponent(session)}"]`
  assert.equal(await text(scope), 'Partial refunds')
  await shoot('rules')
  await page.click(scope)
  await page.waitForFunction(id => [...document.querySelectorAll('.foxwarm-chat-root')].some(root => root.dataset.chatSessionId === id && root.getClientRects().length), {}, session)
  // A revoked rule is reported instead of leaving the reader to look for it.
  await host.api('DELETE', `/api/setup/authorization/approval-rules/${encodeURIComponent(rule.id)}`)
  await page.waitForSelector(link)
  await page.$eval(link, element => element.click())
  await visible('[data-rule-missing]')
})

test('a patch shows each file, and an argument too large to store is loaded and shown as code', async () => {
  await create('patches')
  await send('patch')
  await visible('[data-approval-change]')
  const patch = await text('[data-approval-change]')
  for (const part of ['docs/refunds.md', '# Refunds', 'refunds.js', 'export const fee = 2']) assert.ok(patch.includes(part), part)
  await decide('[data-approval-decision="reject"]')
  await finished('patch')
  // Until the full arguments are there, the request can only be rejected.
  await page.evaluate(() => {
    const original = window.fetch
    window.argumentLoads = []
    window.fetch = (url, options) => /\/approvals\/[^/]+$/.test(String(url)) && !options?.method
      ? new Promise((resolve, reject) => window.argumentLoads.push({ fail: () => resolve(new Response('', { status: 503 })), go: () => original(url, options).then(resolve, reject) }))
      : original(url, options)
    window.restoreFetch = () => { window.fetch = original }
  })
  const decisions = () => page.$$eval('[data-approval-decision], [data-rule-add]', buttons => Object.fromEntries(buttons.map(button => [button.dataset.approvalDecision || 'rule', !button.disabled])))
  await send('large')
  await page.waitForFunction(() => window.argumentLoads.length)
  await visible('[data-approval-decision="reject"]:enabled')
  assert.deepEqual(await decisions(), { reject: true, rule: false, approve: false })
  await page.evaluate(() => window.argumentLoads.forEach(load => load.fail()))
  await visible('[data-approval-args-retry]')
  assert.deepEqual(await decisions(), { reject: true, rule: false, approve: false })
  await shoot('arguments-failed')
  await page.evaluate(() => { window.argumentLoads = [] })
  await page.click('[data-approval-args-retry]')
  await page.waitForFunction(() => window.argumentLoads.length)
  await page.evaluate(() => { window.argumentLoads.forEach(load => load.go()); window.restoreFetch() })
  await visible(approve + ':enabled')
  assert.deepEqual(await decisions(), { reject: true, rule: true, approve: true })
  await page.waitForFunction(() => document.querySelector('[data-approval-change]')?.innerText.includes('const generated0 = 0'))
  assert.equal((await text('[data-approval-change]')).includes('const generated500 = 500'), false)
  await decide('[data-approval-decision="reject"]')
  await finished('large')
})

test('on a phone the buttons stay in view above a long file that folds', async () => {
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await new Promise(done => setTimeout(done, 500))
  await create('rates')
  await send('long')
  await visible('[data-approval-change]')
  assert.equal(await buttonsInView(), true)
  assert.equal((await text('[data-approval-change]')).includes('rate60 ='), false)
  assert.ok(await page.$('[data-approval-actions][data-more-above]'))
  await shoot('phone-write')
  await page.$eval('[data-approval-change] [data-output-gap]', element => element.click())
  await page.waitForFunction(() => document.querySelector('[data-approval-change]').innerText.includes('rate60 ='))
  const scrolls = await page.$eval('[data-question-dock-body]', element => { element.scrollTop = element.scrollHeight / 2; return element.scrollTop > 0 })
  assert.equal(scrolls, true)
  assert.equal(await buttonsInView(), true)
  await page.$eval('[data-question-dock-body]', element => { element.scrollTop = element.scrollHeight })
  await page.waitForFunction(() => !document.querySelector('[data-approval-actions][data-more-above]'))
  // The rule form keeps its buttons in view too.
  await decide('[data-rule-add]')
  await visible('[data-rule-save]:enabled')
  await shoot('phone-rule')
  assert.equal(await page.$eval('[data-rule-save]', element => element.getBoundingClientRect().bottom <= document.querySelector('[data-question-dock-body]').getBoundingClientRect().bottom), true)
  await page.$eval('[data-approval-actions] button', element => element.click())
  await decide('[data-approval-decision="reject"]')
  await finished('long')
  // Folding shortens a file's text and never hides what happens to another file.
  await send('deletes')
  await visible('[data-approval-file="delete"]')
  assert.match(await text('[data-approval-file="delete"]'), /refunds\.js/)
  assert.equal(await page.$eval('[data-approval-file="delete"]', element => element.getBoundingClientRect().bottom < document.querySelector('[data-approval-actions]').getBoundingClientRect().top), true)
  assert.match(await text('[data-approval-file="add"]'), /new\.js\s*\+90/)
  await shoot('phone-patch-delete')
  await decide('[data-approval-decision="reject"]')
  await finished('deletes')
  // Arguments beyond the record: the list comes with the full arguments.
  await send('bigDeletes')
  await visible('[data-approval-file="delete"]')
  assert.match(await text('[data-approval-file="delete"]'), /spare\.js/)
  assert.match(await text('[data-approval-file="add"]'), /\+900/)
  await decide('[data-approval-decision="reject"]')
  await finished('bigDeletes')
  // The list is what runs: a patch without its frame, runs of spaces, and a character that can't be seen.
  for (const name of ['old  name.txt', 'a\u2028b.txt']) await writeFile(join(host.work, name), 'x')
  await send('bare')
  await visible('[data-approval-file="add"]')
  assert.deepEqual(await page.$$eval('[data-approval-file]', rows => rows.map(row => [row.dataset.approvalFile, row.querySelector('[data-approval-path]').innerText])), [['delete', 'old  name.txt'], ['delete', 'aU+2028b.txt'], ['add', 'c.txt']])
  assert.equal(await page.$('[data-approval-patch-unreadable]'), null)
  await shoot('phone-patch-exact-paths')
  await decide()
  await finished('bare')
  for (const name of ['old  name.txt', 'a\u2028b.txt']) await assert.rejects(access(join(host.work, name)))
  await access(join(host.work, 'c.txt'))
  await send('empty')
  await visible('[data-approval-file="write"]')
  assert.equal(await page.$$eval('[data-approval-file-note]', notes => notes.length), 2)
  await shoot('phone-overwrite-empty')
  await decide('[data-approval-decision="reject"]')
  await finished('empty')
  await send('replaces')
  await visible('[data-approval-file="update"]')
  assert.equal(await page.$$eval('[data-approval-file-note]', notes => notes.length), 2)
  await decide('[data-approval-decision="reject"]')
  await finished('replaces')
  await page.setViewport({ width: 1440, height: 900 })
  await new Promise(done => setTimeout(done, 500))
})

test('tabs name each request, and the button counts what is left', async () => {
  await create('batch')
  await send('many')
  await page.waitForFunction(() => document.querySelectorAll('[data-dock-item="approval"]').length === 4)
  const tabs = await page.$$eval('[data-dock-item]', items => items.map(item => item.innerText))
  for (const [index, call] of scripts.many.entries()) assert.ok(tabs[index].includes(JSON.parse(call.arguments).summary), tabs[index])
  await shoot('tabs')
  for (const left of [3, 2, 1]) {
    await visible(approve + ':enabled')
    assert.match(await text(approve), new RegExp(`\\b${left}\\b|${left} 项`))
    await page.click(approve)
    await page.waitForFunction(count => document.querySelectorAll('[data-dock-item="approval"]').length === count, {}, left > 1 ? left : 0)
  }
  await visible(approve + ':enabled')
  assert.doesNotMatch(await text(approve), /\d/)
  await page.click(approve)
  await finished('many')
})

test('an example joins the draft, and saved installation rules reach an open Rules tab', async () => {
  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'agents')
  await visible('[data-architecture-agent-id="main"]')
  await page.click('[data-architecture-agent-id="main"]')
  await visible('[data-agent-tab="rules"]')
  await page.click('[data-agent-tab="rules"]')
  const layer = '[data-rule-layer="installation"]'
  await page.waitForFunction(layer => /1/.test(document.querySelector(layer)?.innerText || ''), {}, layer)
  // The Agent's own editor offers the same examples; Cancel drops them.
  await page.click('[data-rule-edit]')
  await visible('[data-rule-editor] [data-policy-examples]:enabled')
  await page.click('[data-rule-editor] [data-policy-examples]')
  await visible('[data-context-menu-key="exec"]')
  await page.click('[data-context-menu-key="exec"]')
  await page.waitForFunction(() => document.querySelector('[data-rule-editor] .cm-content')?.innerText.includes('ask-exec'))
  await shoot('agent-rules-example')
  await page.click('[data-rule-cancel]')
  assert.deepEqual((await host.api('GET', '/api/agents')).body.agents.find(agent => agent.id === 'main').rules, [])

  await chooseManagementSection(page, 'authorization')
  await visible('[data-authorization-view="policy"]')
  await page.click('[data-authorization-view="policy"]')
  await visible('#setup-panel-authorization [data-policy-examples]:enabled')
  assert.match(await page.$eval('#setup-panel-authorization [data-policy-docs]', element => element.href), /^https:\/\/foxwarm\.net\/(zh\/)?docs\/access-control\/$/)
  await page.click('#setup-panel-authorization [data-policy-examples]')
  await visible('[data-context-menu-key="readOnly"]')
  await shoot('policy-example-menu')
  await page.click('[data-context-menu-key="readOnly"]')
  await page.waitForFunction(() => document.querySelector('#setup-panel-authorization .cm-content')?.innerText.includes('read-only-node'))
  await shoot('policy-example')
  assert.doesNotMatch((await host.api('GET', '/api/setup/authorization')).body.yaml, /read-only-node/)
  await page.click('#setup-panel-authorization [data-save-bar-save]')
  await visible('[data-save-feedback="authorization"][role="status"]')
  await chooseManagementSection(page, 'agents')
  await page.waitForFunction(layer => /2/.test(document.querySelector(layer)?.innerText || ''), {}, layer)
})

test('New agent asks before it drops what was filled in, and Read-only works on master', async () => {
  const dialog = 'form[role="dialog"]', question = '[data-confirm-dialog]'
  const open = async () => { await page.click('[data-management-actions] button[aria-haspopup="dialog"]'); await visible('[data-agent-template-blank]'); await page.click('[data-agent-template-blank]'); await visible('[data-agent-id]') }
  await open()
  await page.keyboard.press('Escape')
  await page.waitForSelector(dialog, { hidden: true })
  await open()
  await page.type('[data-agent-id]', 'reader')
  await page.keyboard.press('Escape')
  await visible(question)
  await shoot('discard')
  await page.keyboard.press('Escape')
  await page.waitForSelector(question, { hidden: true })
  assert.equal(await page.$eval('[data-agent-id]', input => input.value), 'reader')
  // Outside the dialog, then keep editing.
  await page.mouse.click(20, 450)
  await visible(question)
  await page.click('[data-confirm-dialog-cancel]')
  await page.waitForSelector(question, { hidden: true })
  // Escape in an open list closes only the list.
  await page.click('[data-agent-permission-preset]')
  await visible('[role="listbox"]')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[role="listbox"]', { hidden: true })
  assert.equal(await page.$(question), null)
  await chooseSelectOption(page, '[data-agent-permission-preset]', 'readOnly')
  await visible('[data-permission-abilities="readOnly"]')
  assert.equal(await page.$('[data-permission-node-warning]'), null)
  await shoot('read-only-preset')
  await page.click(`${dialog} button[type="submit"]`)
  await page.waitForSelector(dialog, { hidden: true })
  await writeFile(join(host.data, 'agents/reader/notes.txt'), 'readable notes')
  session = await until(async () => (await host.api('GET', '/api/agents')).body.agents.find(agent => agent.id === 'reader') && 'reader/main', 'reader')
  await send('reader')
  await finished('reader')
  const results = Object.fromEntries((await history(session)).filter(part => part.functionResponse).map(part => [part.functionResponse.tool_use_id, JSON.stringify(part.functionResponse.response)]))
  assert.match(results['own-notes'], /readable notes/)
  assert.match(results.state, /no-foxwarm-state/)
  assert.match(results.run, /deny-everything-else/)
  assert.match(results.settings, /deny-everything-else/)
  assert.match(results.nested, /readable notes/)
  assert.equal(results.nested.match(/REFUSED [^"]*deny-everything-else/g)?.length, 3, results.nested)

  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'agents')
  await open()
  await page.type('[data-agent-id]', 'dropped')
  await page.keyboard.press('Escape')
  await visible(question)
  await page.click('[data-confirm-dialog-confirm]')
  await page.waitForSelector(dialog, { hidden: true })
})
