// A wait's stated reason on a real Main with a scripted Responses provider: the Session list
// carries it in the runtime projection, and the Chat waiting indicator, the Detailed and Normal
// Session rows, the Session panel's child rows, System › Sessions rows and Timeline column headers
// show it live in place of the generic wait text, which leads the tooltip and the accessible text.
// A wait without a reason keeps the generic text.
// FOXWARM_SCREENSHOT_DIR=<dir> also writes light and dark screenshots of the row and the indicator.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const theme = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
const fixture = await createHostFixture('wait-reason', {
  onPage: page => page.evaluateOnNewDocument(light => {
    if (!localStorage.getItem('foxwarm_theme_selection_v3')) localStorage.setItem('foxwarm_theme_selection_v3', light)
    if (!localStorage.getItem('foxwarm_session_list_compact_v1')) localStorage.setItem('foxwarm_session_list_compact_v1', 'false')
  }, theme('light')),
})
const REASON = '等待审查结果和全局搜索设计'
const GENERIC = 'Waiting for a session reply'
const failures = []
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input
    const users = input.filter(row => row.role === 'user').map(row => JSON.stringify(row.content)).join('\n')
    const peer = /WAIT-(?:REASON|PLAIN) ([\w./-]+)/.exec(users)?.[1]
    const output = users.includes('WAIT-REASON')
      ? [call('wait-reason', 'wait', { reason: REASON, waitAnySessions: [peer], wakeIfNoActivityAfterSeconds: 3600 })]
      : [call('wait-plain', 'wait', { waitAnySessions: [peer], wakeIfNoActivityAfterSeconds: 3600 })]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

const row = id => `[data-session-id="${id}"]`
const indicator = page => page.evaluate(() => {
  const status = document.querySelector('[data-processing-status-slot] [role="status"]')
  const reason = status?.querySelector('[data-runtime-wait-reason]')
  // The visible caption: without the text only assistive technology reads.
  const caption = status?.querySelector('[data-runtime-caption]')?.cloneNode(true)
  caption?.querySelectorAll('.sr-only').forEach(element => element.remove())
  return status && { label: status.getAttribute('aria-label'), text: caption?.textContent, reason: reason && { text: reason.textContent, title: reason.getAttribute('title') } }
})
// The text assistive technology reads inside an element, from the browser's accessibility tree.
async function axText(page, selector) {
  const tree = await page.accessibility.snapshot({ root: await page.$(selector), interestingOnly: false })
  const names = []
  const walk = node => { if (node.role === 'StaticText' && node.name) names.push(node.name); for (const child of node.children || []) walk(child) }
  if (tree) walk(tree)
  return names.join(' ')
}
// One element's computed accessible name and description.
async function axNode(page, selector) {
  const client = await page.createCDPSession()
  try {
    const { root } = await client.send('DOM.getDocument', { depth: 0 })
    const { nodeId } = await client.send('DOM.querySelector', { nodeId: root.nodeId, selector })
    const { nodes } = await client.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false })
    return { name: nodes[0].name?.value, description: nodes[0].description?.value }
  } finally { await client.detach() }
}
const detailedRow = (page, id) => page.$eval(row(id), element => {
  const summary = element.querySelector('[data-session-runtime-summary]')
  return summary && { text: summary.textContent, title: summary.getAttribute('title'), reason: summary.querySelector('[data-session-wait-reason]')?.textContent ?? null }
})
// Clips the box around every element the selector matches.
async function shoot(page, name, selector, pad = 8) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  const box = await page.$$eval(selector, elements => {
    const rects = elements.map(element => element.getBoundingClientRect())
    const left = Math.min(...rects.map(rect => rect.left)), top = Math.min(...rects.map(rect => rect.top))
    return { x: left, y: top, width: Math.max(...rects.map(rect => rect.right)) - left, height: Math.max(...rects.map(rect => rect.bottom)) - top }
  })
  const x = Math.max(0, box.x - pad), y = Math.max(0, box.y - pad)
  await page.screenshot({ path: join(shots, name), clip: { x, y, width: box.width + pad * 2, height: box.height + pad * 2 }, captureBeyondViewport: false })
}

let failed = false
try {
  await fixture.start()
  const create = async (sessionId, parentSessionId) => {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId, ...(parentSessionId ? { parentSessionId } : {}) })
    assert.equal(created.status, 200, JSON.stringify(created))
    return created.body.sessionId
  }
  const peer = await create('wait-peer')
  const reasoned = await create('wait-reason')
  const plain = await create('wait-plain')
  const lead = await create('wait-lead')
  const child = await create('wait-child', lead)
  const listed = async id => (await fixture.api('GET', '/api/sessions')).body.sessions.find(session => session.id === id)

  const page = await fixture.openApp()
  page.on('pageerror', error => failures.push(error.message))
  await page.setViewport({ width: 1200, height: 800 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), reasoned)
  await page.waitForSelector('[data-chat-timeline="committed"]')

  // The waits begin while the page is open, so the page learns of them live.
  assert((await fixture.api('POST', `/api/sessions/${encodeURIComponent(reasoned)}/message`, { text: `WAIT-REASON ${peer}` })).status < 300)
  assert((await fixture.api('POST', `/api/sessions/${encodeURIComponent(plain)}/message`, { text: `WAIT-PLAIN ${peer}` })).status < 300)
  assert((await fixture.api('POST', `/api/sessions/${encodeURIComponent(child)}/message`, { text: `WAIT-REASON ${peer}` })).status < 300)
  const waiting = await until(async () => {
    const session = await listed(reasoned)
    return session?.runtimeState?.state === 'waiting' && session.runtimeState.waiting
  }, 'listed wait with a reason')
  assert.equal(waiting.waitingFor, 'any-session')
  assert.equal(waiting.reason, REASON)
  const plainWait = await until(async () => {
    const session = await listed(plain)
    return session?.runtimeState?.state === 'waiting' && session.runtimeState.waiting
  }, 'listed wait without a reason')
  assert.equal(plainWait.reason, undefined)

  // Chat: the reason is the visible status; the generic text names it and leads the tooltip.
  const shown = await until(async () => { const value = await indicator(page); return value?.reason && value }, 'Chat shows the reason', 15_000)
    .catch(async error => { console.error(JSON.stringify(await indicator(page))); throw error })
  assert.deepEqual(shown, { label: `${GENERIC}: ${REASON}`, text: REASON, reason: { text: REASON, title: `${GENERIC} · ${REASON}` } })

  // Detailed rows: the reason replaces the generic text, which stays in the title.
  const reasonRow = await until(async () => { const value = await detailedRow(page, reasoned); return value?.reason && value }, 'Detailed row shows the reason')
  assert.equal(reasonRow.reason, REASON)
  assert.equal(reasonRow.title, `${GENERIC} · ${REASON}`)
  const plainRow = await until(async () => { const value = await detailedRow(page, plain); return value?.text.includes(GENERIC) && value }, 'Detailed row keeps the generic text')
  assert.equal(plainRow.reason, null)
  // Assistive technology reads the wait kind before the reason, and the reason once.
  assert.equal(await axText(page, `${row(reasoned)} [data-session-runtime-summary]`), `${GENERIC}: ${REASON}`)
  assert.equal(await axText(page, `${row(plain)} [data-session-runtime-summary]`), GENERIC)
  await shoot(page, 'rows-light.png', `${row(reasoned)}, ${row(plain)}`)
  await shoot(page, 'chat-light.png', '[data-processing-status-slot]')

  // Without a reason, Chat keeps the generic text.
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), plain)
  const generic = await until(async () => { const value = await indicator(page); return value?.text === GENERIC && value }, 'Chat keeps the generic text', 15_000)
    .catch(async error => { console.error(JSON.stringify(await indicator(page))); throw error })
  assert.equal(generic.reason, null)
  assert.equal(generic.label, GENERIC)

  // Session panel: the child row's status line shows the reason and describes the row's button.
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), lead)
  await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${lead}"]`)
  await page.click('[data-session-panel-toggle]')
  const childButton = `[data-session-panel-child="${child}"]`
  await page.waitForFunction(selector => document.querySelector(selector)?.querySelector('[data-session-panel-status]')?.textContent.includes('等待'), { timeout: 15_000 }, childButton)
  assert.deepEqual(await axNode(page, childButton), { name: 'Open wait-child', description: `${GENERIC}: ${REASON}` })
  await page.click('[data-session-panel-toggle]')

  // System › Sessions: the list row, then the Timeline column header.
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), reasoned)
  await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${reasoned}"]`)
  await page.evaluate(() => { location.hash = 'agents' })
  await chooseManagementSection(page, 'sessions')
  const listRow = `[data-architecture-session-id="${reasoned}"]`
  await page.waitForSelector(`${listRow} [data-system-session-wait-reason]`, { timeout: 15_000 })
    .catch(async error => { console.error(await page.evaluate(selector => JSON.stringify({ hash: location.hash, section: document.querySelector('[data-system-section]')?.dataset.systemSection, row: document.querySelector(selector)?.outerHTML.slice(0, 1500) }), listRow)); throw error })
  assert.equal(await page.$eval(`${listRow} [data-system-session-wait-reason]`, element => element.textContent), REASON)
  assert.match(await axText(page, listRow), new RegExp(`${GENERIC}: ${REASON}`))
  assert.equal(await page.$(`[data-architecture-session-id="${plain}"] [data-system-session-wait-reason]`), null)
  await chooseManagementSection(page, 'timeline')
  await page.waitForSelector('[data-timeline-view="columns"]')
  await page.click('[data-timeline-view="columns"]')
  const column = `[data-sequence-column="${reasoned}"] [data-sequence-wait-reason]`
  await page.waitForSelector(column, { timeout: 15_000 })
  assert.equal(await page.$eval(column, element => element.getAttribute('title')), `${GENERIC} · ${REASON}`)
  assert.match(await axText(page, column), new RegExp(`${GENERIC}: ${REASON}$`))
  await shoot(page, 'timeline-light.png', `[data-sequence-column="${reasoned}"]`)

  // System › Overview: the Session's row, and the selected trace's status pill.
  await page.click('[data-status-running]')
  const overviewRow = `[data-overview-session="${reasoned}"]`
  await page.waitForSelector(overviewRow, { timeout: 15_000 })
  assert.equal(await page.$eval(`${overviewRow} .ov-what`, element => element.textContent), REASON)
  assert.equal(await page.$eval(`[data-overview-session="${plain}"] .ov-what`, element => element.textContent), 'waiting')
  await page.click(overviewRow)
  const pill = `[data-overview-trace="${reasoned}"] .ov-pill[data-wait-reason]`
  await page.waitForSelector(pill)
  assert.equal(await page.$eval(pill, element => element.getAttribute('title')), `waiting · ${REASON}`)
  assert.equal(await axText(page, pill), `waiting: ${REASON}`)
  await shoot(page, 'overview-trace-light.png', `[data-overview-trace="${reasoned}"] header`)

  // Normal rows: the status indicator's tooltip and name carry the reason after the generic text.
  await page.evaluate(() => localStorage.setItem('foxwarm_session_list_compact_v1', 'true'))
  await page.reload({ waitUntil: 'networkidle0' })
  const compact = await until(() => page.$eval(row(reasoned), element => element.querySelector('[data-session-status]')?.getAttribute('title')).catch(() => null), 'Normal row status')
  assert.equal(compact, `${GENERIC} · ${REASON}`)
  assert.equal(await page.$eval(row(plain), element => element.querySelector('[data-session-status]')?.getAttribute('title')), GENERIC)

  if (shots) {
    await page.evaluate(selection => {
      localStorage.setItem('foxwarm_theme_selection_v3', selection)
      localStorage.setItem('foxwarm_session_list_compact_v1', 'false')
    }, theme('dark'))
    await page.reload({ waitUntil: 'networkidle0' })
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), reasoned)
    await until(async () => (await indicator(page))?.reason, 'dark Chat shows the reason', 15_000)
    await until(async () => (await detailedRow(page, reasoned))?.reason, 'dark row shows the reason')
    await shoot(page, 'rows-dark.png', `${row(reasoned)}, ${row(plain)}`)
    await shoot(page, 'chat-dark.png', '[data-processing-status-slot]')
  }

  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'The listed runtime projection carries the reason; Chat and Detailed and Normal rows show it live with the generic text in the tooltip; a wait without a reason keeps the generic text.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  await new Promise(done => model.close(done))
}
