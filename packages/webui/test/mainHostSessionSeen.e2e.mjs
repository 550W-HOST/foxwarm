// A turn that finishes while its conversation is out of sight marks the Session "New result".
// Seeing it on one device clears the mark on the viewer's other devices, but not for someone else,
// and the mark stays cleared after a reload and a Main restart.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { shot } from './screenshots.mjs'

const locale = process.env.FOXWARM_SCREENSHOT_LOCALE || 'en'
const zh = locale === 'zh-CN'
const label = zh ? '有新结果' : 'New result'
const host = await createHostFixture('session-seen')
const answers = zh
  ? { reading: '发布说明已经写好，三处改动都附了链接。', report: '本周处理 41 个工单，平均响应 2.3 小时。', audit: '依赖检查完成，两个包需要升级。' }
  : { reading: 'The release notes are ready, with links to all three changes.', report: '41 tickets this week, answered in 2.3 hours on average.', audit: 'The dependency check is done: two packages need an upgrade.' }
const titles = zh ? { reading: '发布说明', report: '工单周报', audit: '依赖检查' } : { reading: 'Release notes', report: 'Weekly tickets', audit: 'Dependency check' }
const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  const key = Object.keys(answers).findLast(key => raw.includes(`go ${key}`)) ?? 'reading'
  const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answers[key] }] }]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(host.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, access: { identities: { sam: { token: 'synthetic-sam', surfaces: { webui: { role: 'member', agents: ['main'] } } } } } }))

const ids = {}, errors = []
let desktop, phone, sam
const row = (page, id) => page.$eval(`[data-session-id="${id}"]`, item => item.innerText + [...item.querySelectorAll('[aria-label]')].map(child => child.getAttribute('aria-label')).join(' ')).catch(() => '')
const marked = async (page, id) => (await row(page, id)).includes(label)
const becomes = (page, id, value, what) => until(async () => await row(page, id) && await marked(page, id) === value, what)
const go = page => id => page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
const send = key => host.api('POST', `/api/sessions/${encodeURIComponent(ids[key])}/message`, { text: `go ${key}` })
const seenDocument = async () => JSON.parse(await readFile(join(host.data, 'state/session-seen.json'), 'utf8')).viewers

async function open(token, viewport, storage = {}) {
  const page = await (await desktop.browser().createBrowserContext()).newPage()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport(viewport)
  await page.evaluateOnNewDocument((token, storage) => {
    localStorage.setItem('foxwarm_token', token)
    for (const [key, value] of Object.entries(storage)) if (localStorage.getItem(key) === null) localStorage.setItem(key, value)
  }, token, { foxwarm_locale_v1: locale, ...storage })
  await page.setCookie({ name: 'foxwarm_token', value: token, url: host.origin })
  await page.goto(host.origin, { waitUntil: 'networkidle0' })
  return page
}

before(async () => {
  await host.start()
  for (const key of Object.keys(answers)) {
    ids[key] = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: key })).body.sessionId
    await host.api('POST', `/api/sessions/${encodeURIComponent(ids[key])}/name`, { name: titles[key] })
  }
  desktop = await host.openApp()
  desktop.on('pageerror', error => errors.push(error.message))
  await desktop.evaluate(locale => { localStorage.setItem('foxwarm_locale_v1', locale); localStorage.setItem('foxwarm_session_idle_unread_v1', '{"version":1,"unread":{"main:audit":1}}') }, locale)
  await desktop.setViewport({ width: 1440, height: 900 })
  await desktop.reload({ waitUntil: 'networkidle0' })
  await desktop.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await go(desktop)(ids.reading)
})
after(async () => {
  try { if (desktop) await host.stop() } finally { await host.cleanup(); await new Promise(done => model.close(done)) }
})

test('a result marks its Session until it is seen, on every device of the viewer', async () => {
  phone = await open(host.token, { width: 390, height: 844, isMobile: true, hasTouch: true })
  sam = await open('synthetic-sam', { width: 1440, height: 900 })
  await until(async () => (await seenDocument())['identity:sam'], 'the member has visited')
  assert.equal(await desktop.evaluate(() => localStorage.getItem('foxwarm_session_idle_unread_v1')), null, 'the old browser-local record is gone')
  for (const key of Object.keys(ids)) assert.equal(await marked(desktop, ids[key]), false, 'old Sessions start unmarked')

  await desktop.bringToFront()
  for (const key of ['reading', 'report', 'audit']) assert((await send(key)).status < 300)
  await becomes(desktop, ids.report, true, 'the report is marked')
  await becomes(desktop, ids.audit, true, 'the check is marked')
  await sleep(500)
  assert.equal(await marked(desktop, ids.reading), false, 'the open conversation is seen as it finishes')
  await shot(desktop, { journey: 'J02', step: 'sidebar', caption: 'New results in the list', name: `15-list-${locale}` })

  await phone.bringToFront()
  if (!await phone.$(`[data-session-id="${ids.report}"]`)) await phone.evaluate(() => history.back())
  await becomes(phone, ids.report, true, 'the phone marks it too')
  await becomes(phone, ids.reading, false, 'seen on the desktop')
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await shot(phone, { journey: 'J02', step: 'sidebar', caption: 'New results on a phone', name: `15-phone-${locale}` })
  await becomes(sam, ids.report, true, 'the member has not seen it')

  // The list re-sorts as activity arrives, and a tap goes to a position: click the row itself.
  await phone.$eval(`[data-session-id="${ids.report}"]`, item => item.click())
  await until(async () => (await seenDocument()).instance.seen[ids.report], 'the phone reports the result it opened')
  await desktop.bringToFront()
  await becomes(desktop, ids.report, false, 'seen on the phone clears the desktop')
  assert.equal(await marked(desktop, ids.audit), true)
  assert.equal(await marked(sam, ids.report), true, 'someone else still has it new')
})

test('seen results survive a reload and a restart, and are reported once', async () => {
  let reports = 0
  desktop.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/session-list/seen')) reports++ })
  await go(desktop)(ids.audit)
  await becomes(desktop, ids.audit, false, 'opening it clears the mark')
  await sleep(1500)
  assert.equal(reports, 1)
  const viewers = await seenDocument()
  assert.deepEqual(Object.keys(viewers).sort(), ['identity:sam', 'instance'])
  assert.ok(viewers.instance.seen[ids.report] && !viewers['identity:sam'].seen[ids.report])
  // A result the Session doesn't have can't hide a later one.
  await host.api('POST', '/api/session-list/seen', { sessionId: ids.report, resultAt: Date.now() + 3_600_000 })
  assert.deepEqual(await seenDocument(), viewers)

  await host.stop(); await host.start()
  await desktop.reload({ waitUntil: 'networkidle0' })
  await until(() => row(desktop, ids.report), 'the list')
  await sleep(1000)
  for (const key of Object.keys(ids)) assert.equal(await marked(desktop, ids[key]), false, key)
})

test('the detailed rows and the collapsed sidebar show the mark', async () => {
  await phone.close() // It still shows the report, so the next result would be seen there.
  await desktop.bringToFront(); await go(desktop)(ids.reading)
  await sleep(500)
  assert((await send('report')).status < 300)
  await becomes(desktop, ids.report, true, 'a later result is new again')
  await desktop.evaluate(() => localStorage.setItem('foxwarm_sidebar_collapsed_v1', 'true'))
  await desktop.reload({ waitUntil: 'networkidle0' })
  await desktop.waitForFunction(label => [...document.querySelectorAll('.foxwarm-sidebar-rail-list button')].some(item => item.getAttribute('aria-label')?.includes(label)), {}, label)
  await shot(desktop, { journey: 'J02', step: 'sidebar', caption: 'New result in the collapsed sidebar', name: `15-collapsed-${locale}` })
  await desktop.evaluate(() => { localStorage.setItem('foxwarm_sidebar_collapsed_v1', 'false'); localStorage.setItem('foxwarm_session_list_compact_v1', 'false') })
  await desktop.reload({ waitUntil: 'networkidle0' })
  await becomes(desktop, ids.report, true, 'the detailed row')
  await shot(desktop, { journey: 'J02', step: 'sidebar', caption: 'New result in detailed rows', name: `15-detailed-${locale}` })
  assert.deepEqual(errors, [])
})
