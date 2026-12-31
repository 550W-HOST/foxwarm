import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { responsesHistory } from './ctlModelCalls.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

// Simple mode as a Cloud space sees it, on a real Main with a scripted Responses provider: the
// welcome topic's prepared name giving way to a generated title, New topic reusing an empty topic
// and the menu leaving empty topics out, and the menu's free allowance, help, signed-in account
// and Sign out. The Cloud-only answers (sign-in methods, the account login and platform usage)
// are supplied by request interception; file mode shows none of those entries. Management ›
// Notifications is checked in both languages. Screenshots go to FOXWARM_SCREENSHOT_DIR.

const shots = screenshotDir(import.meta.url)
const textOf = item => (item.content || []).map(part => part.text || '').join('')
const final = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
const MOBILE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const DESKTOP = { width: 1280, height: 800 }

function mockProvider() {
  const titles = []
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    const complete = output => { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'cloud-' + Date.now(), output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n'); response.end() }
    if (raw.includes('short titles for conversations')) {
      const users = responsesHistory(body).filter(item => item.role === 'user').map(textOf).join('\n')
      titles.push(users)
      return complete(final(users.includes('绍兴') ? '绍兴两日游' : 'Trip ideas'))
    }
    complete(final('好的，我记下了。'))
  })
  return {
    titles,
    async start() { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return 'http://127.0.0.1:' + server.address().port },
    async stop() { await new Promise(done => server.close(done)) },
  }
}

const modelsYaml = baseUrl => `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-cloud-provider\n    models: [wire]\n`

const week = { start: '2026-12-18T11:52:00Z', end: '2026-12-25T11:52:00Z' }
const usage = spentUsd => ({ budgetUsd: 5, spentUsd, periodStart: week.start, periodEnd: week.end, models: [] })
const account = { id: '00000000-0000-4000-8000-0000000000a1', displayName: 'Alice Example', avatarUrl: null, identities: [{ provider: 'github', value: 'alice', emailVerified: false }] }

async function shot(page, name) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  await sleep(300)
  await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false })
}

async function reopen(page, viewport, locale) {
  // Closing the phone drawer or Settings gives back a history entry. Let that navigation
  // finish before it can cancel the reload triggered by changing mobile emulation.
  if (await page.$('[data-simple-drawer]')) await page.click('[data-simple-drawer] [data-simple-sidebar-toggle]')
  await page.waitForFunction(() => !history.state?.simpleOverlay)
  await page.evaluate(value => value ? localStorage.setItem('foxwarm_locale_v1', value) : localStorage.removeItem('foxwarm_locale_v1'), locale)
  await page.setViewport(viewport)
  await page.reload({ waitUntil: 'networkidle0' })
  await waitForWebUiReady(page)
  await page.waitForSelector('[data-simple-app] .foxwarm-chat-root')
}

// The topics are in the sidebar; on a phone it is a drawer that ☰ opens.
async function openSidebar(page) {
  if (await page.$('[data-simple-drawer-open]') && !await page.$('[data-simple-drawer]')) await page.click('[data-simple-drawer-open]')
  await page.waitForSelector('[data-simple-topics]', { timeout: 15_000 })
}

// The account card at the sidebar's foot opens the menu.
async function openMenu(page) {
  await openSidebar(page)
  if (!await page.$('[data-simple-menu]')) await page.click('[data-simple-account-card]')
  await page.waitForSelector('[data-simple-menu]', { timeout: 15_000 })
}

const menuTopics = page => page.$$eval('[data-simple-topic]', rows => rows.map(row => row.dataset.simpleTopic))

test('a Cloud space: welcome title, empty topics, allowance, help, account and notifications', async () => {
  const provider = mockProvider(), baseUrl = await provider.start()
  const fixture = await createHostFixture('simple-cloud')
  const zh = await catalog('simple', 'zh-CN'), en = await catalog('simple')
  try {
    await writeFile(fixture.modelPath, modelsYaml(baseUrl))
    const config = join(fixture.data, 'state/config.yaml')
    await writeFile(config, await readFile(config, 'utf8') + 'sessionAutoTitle: true\n')
    await writeFile(join(fixture.data, 'state/webui.json'), JSON.stringify({ modeChoice: 'pending' }))
    await fixture.start()
    const topics = async () => (await fixture.api('GET', '/api/session-list/topics')).body.sessions

    // The Chinese mode choice creates the welcome topic with its prepared name.
    const choice = await fixture.api('POST', '/api/webui/settings', { mode: 'simple', locale: 'zh-CN' })
    assert.equal(choice.body.firstSessionId, 'main')
    assert.deepEqual((await topics()).map(row => [row.id, row.displayName]), [['main', '欢迎']])

    const page = await fixture.openApp()
    const session = (await fixture.api('GET', '/api/auth/session')).body
    const cloud = { signedIn: true, spent: 0.32 }
    await page.setRequestInterception(true)
    const signOuts = []
    const cloudAnswers = request => {
      const path = new URL(request.url()).pathname
      const json = body => request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      if (path.endsWith('/api/auth/signout')) signOuts.push(request.method())
      if (path.endsWith('/api/auth/methods')) return json({ hosted: true })
      if (path.endsWith('/api/auth/session')) return json(cloud.signedIn ? { ...session, accountId: account.id, account } : session)
      if (path.endsWith('/api/platform-usage')) return json(usage(cloud.spent))
      return request.continue()
    }
    page.on('request', cloudAnswers)
    // The Cloud entries follow the server's `hosted` answer; nothing is remembered in this browser.
    await page.evaluate(() => localStorage.removeItem('foxwarm_cloud_space_v1'))
    await reopen(page, DESKTOP, 'zh-CN')
    assert.equal(await page.$eval('[data-simple-topic-title]', element => element.textContent), '欢迎')

    // Writing in the welcome topic replaces the prepared name with a generated title.
    await page.click('[data-simple-app] .foxwarm-chat-root .cm-content')
    await page.keyboard.type('帮我规划一个绍兴两日游')
    await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
    await until(async () => (await topics())[0]?.displayName === '绍兴两日游', 'the welcome topic is retitled')
    assert.match(provider.titles[0], /绍兴两日游/)
    await page.waitForFunction(() => document.querySelector('[data-simple-topic-title]')?.textContent === '绍兴两日游', { timeout: 15_000 })

    // New topic starts one topic; pressing it again on that empty topic starts no other.
    await page.click('[data-simple-new-topic]')
    await page.waitForFunction(() => document.querySelector('.foxwarm-chat-root')?.dataset.chatSessionId !== 'main', { timeout: 15_000 })
    const fresh = await page.$eval('.foxwarm-chat-root', element => element.dataset.chatSessionId)
    await page.click('[data-simple-new-topic]')
    await sleep(800)
    assert.equal(await page.$eval('.foxwarm-chat-root', element => element.dataset.chatSessionId), fresh)
    assert.deepEqual((await topics()).map(row => row.id).sort(), ['main', fresh].sort())
    // The open empty topic is listed; once another topic is open it isn't.
    await openSidebar(page)
    await until(async () => JSON.stringify(await menuTopics(page)) === JSON.stringify([fresh, 'main']), 'the sidebar lists the open empty topic')
    await page.click('[data-simple-topic="main"]')
    await page.waitForFunction(() => document.querySelector('.foxwarm-chat-root')?.dataset.chatSessionId === 'main', { timeout: 15_000 })
    await until(async () => JSON.stringify(await menuTopics(page)) === JSON.stringify(['main']), 'the sidebar leaves out the empty topic once another is open')
    // From another topic, New topic opens the empty one instead of starting a third.
    await page.click('[data-simple-new-topic]')
    await page.waitForFunction(id => document.querySelector('.foxwarm-chat-root')?.dataset.chatSessionId === id, { timeout: 15_000 }, fresh)
    assert.equal((await topics()).length, 2)
    // Many newer empty topics (as repeated presses used to leave) don't push the open topic or
    // older conversations out of the menu: the server leaves empty ones out before its limit.
    for (let index = 0; index < 21; index++) await fixture.api('POST', '/api/sessions', {})
    await reopen(page, DESKTOP, 'zh-CN')
    await openSidebar(page)
    await until(async () => JSON.stringify(await menuTopics(page)) === JSON.stringify([fresh, 'main']), 'empty topics stay out of the sidebar')
    await page.evaluate(id => localStorage.setItem('foxwarm_simple_topic_v1', id), 'main')

    // The menu: this week's allowance as a share, help, the account and Sign out.
    for (const [locale, viewport, name, text] of [['zh-CN', DESKTOP, 'zh-CN-desktop', zh], ['zh-CN', MOBILE, 'zh-CN-mobile', zh], [null, DESKTOP, 'en-desktop', en], [null, MOBILE, 'en-mobile', en]]) {
      await reopen(page, viewport, locale)
      await openMenu(page)
      await page.waitForSelector('[data-simple-allowance="available"]')
      assert.equal(await page.$eval('[data-simple-allowance-used]', element => element.textContent), text.text('simple.allowance.used', { percent: '6%' }))
      assert.match(await page.$eval('[data-simple-allowance-renews]', element => element.textContent), locale ? /恢复$/ : /^Renews /)
      assert.equal(await page.$eval('[data-simple-menu-help]', link => link.href), locale ? 'https://foxwarm.net/zh/docs/cloud/' : 'https://foxwarm.net/docs/cloud/')
      assert.equal(await page.$eval('[data-simple-menu-help]', link => link.target), '_blank')
      assert.match(await page.$eval('[data-simple-account-name]', element => element.innerText), /Alice Example\s+GitHub alice/)
      assert.ok(await page.$('[data-simple-menu] [data-account-sign-out]'))
      // The card itself names the account and shows the allowance bar.
      assert.match(await page.$eval('[data-simple-account-card]', element => element.textContent), /Alice Example/)
      assert.ok(await page.$('[data-simple-account-card] [data-simple-account-allowance]'))
      await shot(page, name + '-simple-menu')
    }

    // Used up: the row says so and what that means; it opens Model settings.
    cloud.spent = 5.01
    await reopen(page, MOBILE, 'zh-CN')
    await openMenu(page)
    await page.waitForSelector('[data-simple-allowance="exhausted"]')
    assert.equal(await page.$eval('[data-simple-allowance-used]', element => element.textContent), zh.text('simple.allowance.usedUp'))
    assert.match(await page.$eval('[data-simple-allowance]', element => element.textContent), new RegExp(zh.text('simple.allowance.paused')))
    await shot(page, 'zh-CN-mobile-allowance-used-up')
    await page.click('[data-simple-allowance]')
    await page.waitForSelector('[data-simple-setup] [data-platform-budget]', { timeout: 15_000 })
    await page.click('[data-simple-setup-close]')

    // An access-token login to a Cloud space can sign out too, without an account to show.
    cloud.signedIn = false
    cloud.spent = 0.32
    await reopen(page, DESKTOP, null)
    await openMenu(page)
    await page.waitForSelector('[data-simple-menu] [data-account-sign-out]')
    assert.equal(await page.$('[data-simple-account-name]'), null)

    // Management › Notifications speaks the page's language.
    const notifications = await catalog('notifications', 'zh-CN'), notificationsEn = await catalog('notifications')
    for (const [locale, viewport, name, text] of [['zh-CN', DESKTOP, 'zh-CN-desktop', notifications], ['zh-CN', MOBILE, 'zh-CN-mobile', notifications], [null, DESKTOP, 'en-desktop', notificationsEn], [null, MOBILE, 'en-mobile', notificationsEn]]) {
      await reopen(page, viewport, locale)
      await openMenu(page)
      if (locale) await page.click('[data-simple-menu-notifications]')
      else {
        await page.click('[data-simple-menu-model]')
        await page.waitForSelector('[data-simple-setup] [data-management-center]', { timeout: 15_000 })
        if (viewport === MOBILE) {
          await page.waitForSelector('[data-simple-setup] [data-management-section="models"] .mobile-header-circle', { visible: true })
          await page.click('[data-simple-setup] [data-management-section="models"] .mobile-header-circle')
        }
        await page.waitForSelector('[data-simple-setup] [data-management-nav="notifications"]', { visible: true })
        await page.click('[data-simple-setup] [data-management-nav="notifications"]')
      }
      await page.waitForSelector('#setup-panel-notifications [data-question-notification-choice]', { visible: true })
      const body = await page.$eval('#setup-panel-notifications', element => element.textContent)
      for (const key of ['notifications.permission.title', 'notifications.questions.title', 'notifications.questions.watchedHint', 'notifications.idle.lead']) assert.ok(body.includes(text.text(key)), key)
      await shot(page, name + '-notifications')
      await page.click('[data-simple-setup-close]')
    }

    // File mode shows none of the Cloud entries, even with a stale remembered Cloud hint.
    page.off('request', cloudAnswers)
    await page.setRequestInterception(false)
    await page.evaluate(() => localStorage.setItem('foxwarm_cloud_space_v1', '1'))
    await reopen(page, DESKTOP, null)
    await openMenu(page)
    await sleep(500)
    assert.deepEqual(await page.evaluate(() => ['[data-simple-allowance]', '[data-simple-menu-help]', '[data-account-sign-out]'].map(selector => !!document.querySelector(selector))), [false, false, false])

    // Signing out an access-token login to a Cloud space forgets it here; there is no server
    // login to revoke, so no sign-out request is made.
    await page.setRequestInterception(true)
    page.on('request', cloudAnswers)
    await reopen(page, DESKTOP, null)
    await openMenu(page)
    await page.waitForSelector('[data-simple-menu] [data-account-sign-out]')
    await Promise.all([page.waitForNavigation(), page.click('[data-simple-menu] [data-account-sign-out]')])
    assert.match(page.url(), /\/login\.html$/)
    assert.deepEqual(signOuts, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
})
