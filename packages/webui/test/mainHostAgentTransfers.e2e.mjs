// The original App on an owned normal Main, with the Agent transfer routes stubbed in the browser
// (the routes belong to the backend's transfer work): the Setup tab follows the capability and the
// sign-in, and a frozen Agent shows its state with Unfreeze in the Agent groups of the session
// list, New session and Simple mode (paused conversations with Resume), on a desktop and a phone.
// AGENT_TRANSFERS_SCREENSHOT_DIR=<dir> writes screenshots of those surfaces in English and Chinese.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep } from './mainHostFixture.mjs'
import { catalog } from './i18nCatalog.mjs'

const host = await createHostFixture('agent-transfers', { env: {} })
const screenshots = process.env.AGENT_TRANSFERS_SCREENSHOT_DIR
const en = await catalog('agentTransfers'), zh = await catalog('agentTransfers', 'zh-CN')
const simpleEn = await catalog('simple'), simpleZh = await catalog('simple', 'zh-CN')
const sidebar = { en: await catalog('sidebar'), 'zh-CN': await catalog('sidebar', 'zh-CN') }
const agentCreation = { en: await catalog('agentCreation'), 'zh-CN': await catalog('agentCreation', 'zh-CN') }
await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} } }))
// No turn runs here; the provider only completes Setup.
await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'], contextLimit: 100000 } } }))

// The browser's view of the transfer routes.
const stub = { capability: { export: true, import: true, admissions: true }, frozen: new Set(), unfreezes: [] }
let page
const errors = []

async function shoot(name) {
  if (!screenshots) return
  await mkdir(screenshots, { recursive: true })
  await sleep(250)
  await page.screenshot({ path: join(screenshots, name + '.png'), captureBeyondViewport: false })
}
async function setLocale(locale) {
  await page.evaluate(value => value ? localStorage.setItem('foxwarm_locale_v1', value) : localStorage.removeItem('foxwarm_locale_v1'), locale)
  await page.reload({ waitUntil: 'networkidle0' })
}
const confirmNext = accept => new Promise(resolve => page.once('dialog', dialog => { resolve(dialog.message()); void (accept ? dialog.accept() : dialog.dismiss()) }))

async function intercept(request) {
  const url = new URL(request.url())
  const path = url.pathname
  const respond = (status, body) => request.respond({ status, contentType: 'application/json', body: JSON.stringify(body) })
  if (path === '/api/agents' && request.method() === 'GET') {
    const real = await host.api('GET', '/api/agents')
    for (const agent of real.body.agents || []) if (stub.frozen.has(agent.id)) agent.frozenForTransfer = true
    return respond(real.status, real.body)
  }
  const unfreeze = /^\/api\/agents\/([^/]+)\/unfreeze$/.exec(path)
  if (unfreeze && request.method() === 'POST') {
    const agent = decodeURIComponent(unfreeze[1])
    stub.unfreezes.push(agent)
    stub.frozen.delete(agent)
    return respond(200, { agent, frozenForTransfer: false })
  }
  if (path === '/api/setup/status' && request.method() === 'GET') {
    const real = await host.api('GET', '/api/setup/status')
    if (stub.capability) real.body.capabilities = { ...(real.body.capabilities || {}), agentTransfers: stub.capability }
    return respond(real.status, real.body)
  }
  if (path === '/api/agent-transfers' && request.method() === 'GET') return respond(200, { jobs: [], nextOffset: null, occupiedJobId: null })
  return request.continue()
}

before(async () => {
  await host.start()
  const created = await host.api('POST', '/api/agents', { agentId: 'evals', displayName: 'Evaluations' })
  assert.equal(created.status, 201, JSON.stringify(created))
  assert.equal((await host.api('POST', '/api/sessions', { agentId: 'evals', sessionId: 'runner' })).status, 200)
  page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setRequestInterception(true)
  page.on('request', request => { void intercept(request).catch(error => { errors.push(String(error)); void request.continue().catch(() => {}) }) })
  await page.setViewport({ width: 1280, height: 860 })
  await page.evaluate(() => localStorage.setItem('foxwarm_session_list_grouping_v1', 'agent'))
  await page.reload({ waitUntil: 'networkidle0' })
})
after(async () => {
  try { if (page) await host.stop() } finally { await host.cleanup() }
})

test('Setup shows Agent transfers only with the capability', async () => {
  stub.capability = null
  await page.evaluate(() => { location.hash = 'setup' })
  await page.waitForSelector('[data-setup-tab="appearance"]')
  await page.waitForSelector('[data-setup-tab="models"] [data-setup-tab-status]')
  assert.equal(await page.$('[data-setup-tab="transfers"]'), null)

  stub.capability = { export: true, import: true, admissions: true }
  stub.frozen = new Set(['evals'])
  await page.reload({ waitUntil: 'networkidle0' })
  await page.waitForSelector('[data-setup-tab="transfers"]')
  await page.click('[data-setup-tab="transfers"]')
  await page.waitForSelector('[data-transfer-frozen-agent="evals"]')
  assert.match(await page.$eval('[data-transfer-frozen-agent="evals"]', element => element.textContent), /Evaluations/)
  assert.ok(await page.$('#agent-transfer-export-agent option[value="evals"]'))
  await shoot('app-setup-transfers-desktop-en')
  assert.deepEqual(errors, [])
})

test('a frozen Agent group shows its state and unfreezes from its menu; New session says it is frozen', async () => {
  for (const [locale, messages] of [['en', en], ['zh-CN', zh]]) {
    stub.frozen = new Set(['evals'])
    await setLocale(locale)
    await page.evaluate(() => { location.hash = '' })
    await page.waitForSelector('[data-session-group="evals"] [data-session-group-frozen]')
    assert.equal(await page.$('[data-session-group="main"] [data-session-group-frozen]'), null)

    await page.click(`.foxwarm-sidebar-frame button[aria-haspopup="dialog"][aria-label="${sidebar[locale].text('sidebar.newSession')}"]`)
    await page.waitForSelector('[data-creation-agent="evals"] [data-creation-agent-frozen]')
    await page.click('[data-creation-agent="evals"]')
    await page.waitForSelector('[data-creation-agent-frozen-notice]')
    // The server refuses new Sessions in a frozen Agent, so Create isn't offered.
    assert.equal(await page.$eval('form[role="dialog"] button[type="submit"]', button => button.disabled), true)
    await page.click('[data-creation-agent="main"]')
    await page.waitForFunction(() => !document.querySelector('[data-creation-agent-frozen-notice]') && !document.querySelector('form[role="dialog"] button[type="submit"]').disabled)
    await page.click('[data-creation-agent="evals"]')
    await page.waitForSelector('[data-creation-agent-frozen-notice]')
    await shoot(`app-new-session-frozen-desktop-${locale}`)
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-creation-agent-frozen-notice]'))

    const header = await page.$('[data-session-group="evals"] [data-session-section-header]')
    const box = await header.boundingBox()
    await page.mouse.click(box.x + 20, box.y + box.height / 2, { button: 'right' })
    await page.waitForSelector('[data-context-menu-key="unfreeze"]')
    assert.equal(await page.$eval('[data-context-menu-key="new-session"]', button => button.disabled), true)
    assert.equal(await page.$eval('[data-context-menu-note]', element => element.textContent), agentCreation[locale].text('agentCreation.frozen'))
    assert.equal(await page.$eval('[data-session-group-create="evals"]', button => button.disabled), true)
    await shoot(`app-session-group-frozen-desktop-${locale}`)
    const question = confirmNext(true)
    await page.click('[data-context-menu-key="unfreeze"]')
    assert.equal(await question, messages.text('agentTransfers.unfreezeConfirm', { agent: 'Evaluations' }))
    await page.waitForFunction(() => !document.querySelector('[data-session-group="evals"] [data-session-group-frozen]'))
    assert.equal(stub.unfreezes.at(-1), 'evals')
    assert.equal(await page.$eval('[data-session-group-create="evals"]', button => button.disabled), false)
  }
  await setLocale(null)
  assert.deepEqual(errors, [])
})

test('Simple mode pauses conversations while main is frozen and resumes them', async () => {
  assert.equal((await host.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
  for (const [locale, messages, mobile] of [['en', simpleEn, false], ['zh-CN', simpleZh, true], ...(screenshots ? [['en', simpleEn, true], ['zh-CN', simpleZh, false]] : [])]) {
    stub.frozen = new Set(['main'])
    await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1280, height: 860 })
    await setLocale(locale)
    await page.waitForSelector('[data-simple-app] [data-simple-paused]', { timeout: 15000 })
    assert.equal(await page.$eval('[data-simple-paused] span', element => element.textContent), messages.text('simple.paused.notice'))
    assert.equal(await page.$eval('[data-simple-new-topic]', button => button.disabled), true, 'no new topic while main is frozen')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await shoot(`app-simple-paused-${mobile ? 'mobile' : 'desktop'}-${locale}`)
    const question = confirmNext(true)
    await page.click('[data-simple-resume]')
    assert.equal(await question, messages.text('simple.paused.resumeConfirm'))
    await page.waitForFunction(() => !document.querySelector('[data-simple-paused]'))
    assert.equal(stub.unfreezes.at(-1), 'main')
    assert.equal(await page.$eval('[data-simple-new-topic]', button => button.disabled), false)
  }
  assert.deepEqual(errors, [])
})
