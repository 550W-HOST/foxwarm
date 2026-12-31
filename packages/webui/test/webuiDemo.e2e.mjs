#!/usr/bin/env node
// Static WebUI demo: builds the demo bundle, serves it under /demo/ from a plain
// static server, and checks that it boots from the recorded snapshot with no
// failed or unrecorded requests, renders every view, opens showcase Sessions
// from direct links, and refuses write actions.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, normalize, resolve } from 'node:path'
import test from 'node:test'
import puppeteer from 'puppeteer-core'
import { unpackSnapshot } from '../demo/src/pack.mjs'

const webui = resolve(import.meta.dirname, '..')
const snapshot = unpackSnapshot(JSON.parse(await readFile(join(webui, 'demo/fixtures/snapshot.json'), 'utf8')))
const showcase = ['tidepool/fix-ci', 'tidepool/release', 'tidepool/support', 'tidepool/runner', 'tidepool/proration-v2']
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm' }

async function buildDemo() {
  if (process.env.FOXWARM_DEMO_DIST) return { dir: resolve(process.env.FOXWARM_DEMO_DIST), owned: false }
  const dir = await mkdtemp(join(tmpdir(), 'fw-webui-demo-'))
  const result = spawnSync(process.execPath, [join(webui, 'node_modules/vite/bin/vite.js'), 'build', '--config', 'vite.demo.config.ts', '--configLoader', 'runner', '--logLevel', 'error'], {
    cwd: webui, env: { ...process.env, FOXWARM_DEMO_OUT_DIR: dir }, encoding: 'utf8',
  })
  assert.equal(result.status, 0, `demo build failed:\n${result.stdout}\n${result.stderr}`)
  return { dir, owned: true }
}

// Serves the build only under /demo/, like the website deployment.
async function serve(dir) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (!url.pathname.startsWith('/demo/')) { res.writeHead(404); res.end(); return }
    let file = normalize(join(dir, url.pathname.slice('/demo/'.length)))
    if (!file.startsWith(dir)) { res.writeHead(403); res.end(); return }
    try { if ((await stat(file)).isDirectory()) file = join(file, 'index.html') } catch {}
    try {
      const body = await readFile(file)
      res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' })
      res.end(body)
    } catch { res.writeHead(404); res.end() }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

test('static WebUI demo boots from the snapshot and stays read-only', { timeout: 180_000 }, async () => {
  for (const id of snapshot.sessions) {
    const entry = snapshot.get[`/sessions/${encodeURIComponent(id)}/history/turns`]
    assert.equal(entry?.status, 200, `missing turn index for ${id}`)
    assert.ok(Array.isArray(entry.body.turns), `invalid turn index for ${id}`)
  }
  const build = await buildDemo()
  const server = await serve(build.dir)
  const browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  const problems = []
  try {
    const html = await readFile(join(build.dir, 'index.html'), 'utf8')
    assert.match(html, /<meta name="robots" content="noindex, nofollow"/)

    const watch = (page, label) => {
      page.on('requestfailed', request => problems.push(`${label} failed ${request.url()} ${request.failure()?.errorText}`))
      page.on('response', response => { if (response.status() >= 400) problems.push(`${label} HTTP ${response.status()} ${response.url()}`) })
      page.on('pageerror', error => problems.push(`${label} pageerror ${error.message}`))
      page.on('console', message => { if (message.text().includes('[Foxwarm demo]') || message.type() === 'error') problems.push(`${label} console ${message.type()} ${message.text()}`) })
      return page
    }
    const base = `http://127.0.0.1:${server.address().port}/demo/`
    const names = Object.fromEntries(snapshot.sessions.map(id => [id, snapshot.rows[id]?.displayName || id]))
    const open = async (page, url) => {
      await page.goto('about:blank')
      await page.goto(url, { waitUntil: 'networkidle0' })
      await page.waitForSelector('[data-fox-splash]', { hidden: true })
    }
    const listPositions = async (page, ids) => {
      await page.waitForFunction(text => document.body.innerText.includes(text), { timeout: 15000 }, names[ids[0]])
      return page.evaluate(labels => labels.map(label => document.body.innerText.indexOf(label)), ids.map(id => names[id]))
    }
    const assertShowcaseFirst = async page => {
      const order = await listPositions(page, [...showcase, 'gallery/markdown'])
      assert(order.every(index => index >= 0), `missing Sessions in the list: ${order}`)
      assert(Math.max(...order.slice(0, -1)) < order.at(-1), 'showcase Sessions precede the gallery')
    }
    // A cold `#session/<id>` load, as the website links the showcase Sessions.
    const openFromLink = async (page, id) => {
      await open(page, `${base}#session/${encodeURIComponent(id)}`)
      await page.waitForFunction(expected => decodeURIComponent(location.hash) === `#tab/chat:${expected}` && document.querySelector('[data-chat-timeline="committed"]')?.textContent?.trim(), { timeout: 15000 }, id)
      await page.waitForNetworkIdle({ idleTime: 200, timeout: 10000 }).catch(() => {})
    }

    const page = watch(await browser.newPage(), 'desktop')
    await page.setViewport({ width: 1440, height: 900 })
    await open(page, base)
    await assertShowcaseFirst(page)

    for (const view of ['conversation', 'grouped', 'detailed']) {
      await page.evaluate(value => localStorage.setItem('foxwarm_timeline_view_v1', value), view)
      await page.reload({ waitUntil: 'networkidle0' })
      for (const id of [...showcase, ...snapshot.sessions.filter(id => id.startsWith('gallery'))]) {
        await page.evaluate(value => { location.hash = value }, `#tab/chat:${id}`)
        await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent?.trim(), { timeout: 15000 })
        await page.waitForNetworkIdle({ idleTime: 200, timeout: 10000 }).catch(() => {})
        if (view === 'conversation' && id === 'tidepool/fix-ci') {
          await page.waitForSelector('.foxwarm-turn-rail-tick', { visible: true })
          await page.click('[data-activity-toggle="top"]')
          await page.waitForSelector('[data-activity-details] [data-search-row]')
          assert.equal(await page.$('[data-activity-details] [role=alert]'), null)
        }
      }
    }

    await page.evaluate(() => localStorage.clear())
    for (const id of showcase) await openFromLink(page, id)

    // Both forms of the Sessions Timeline replay the recorded activity.
    await page.evaluate(() => { location.hash = '#tab/manage:timeline' })
    await page.waitForSelector('[data-waterfall-row="session"]')
    await page.click('[data-timeline-view="columns"]')
    await page.waitForSelector('[data-sequence-row]')
    await page.waitForNetworkIdle({ idleTime: 200, timeout: 10000 }).catch(() => {})
    await page.evaluate(() => localStorage.clear())

    // A completed Task opens with its result.
    await page.evaluate(() => { location.hash = '#tab/manage:tasks' })
    await page.waitForSelector('[data-tasks-view] [data-task-scope="history"]', { visible: true })
    await page.click('[data-tasks-view] [data-task-scope="history"]')
    await page.waitForSelector('[data-tasks-view] [data-task-row] button', { visible: true })
    await page.click('[data-tasks-view] [data-task-row] button')
    await page.waitForFunction(() => document.querySelector('[data-task-details]')?.textContent.includes('Rounding audit complete.'), { timeout: 10000 })
    await page.waitForNetworkIdle({ idleTime: 200, timeout: 10000 }).catch(() => {})
    assert.equal(await page.$('[data-task-details] [role=alert]'), null)
    await page.evaluate(() => localStorage.clear())

    // Phones: a first visit lists the showcase first; the Flat list (the WebUI's phone
    // default) shows every Session at the top level; the Session links open directly.
    const phone = await browser.createBrowserContext()
    try {
      const mobile = watch(await phone.newPage(), 'phone')
      await mobile.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
      await open(mobile, base)
      await assertShowcaseFirst(mobile)
      await mobile.evaluate(() => localStorage.setItem('foxwarm_session_list_mobile_view_mode_v1', 'flat-time'))
      await open(mobile, base)
      const flat = await listPositions(mobile, snapshot.sessions)
      assert(flat.every(index => index >= 0), `Flat list misses Sessions: ${snapshot.sessions.filter((_, index) => flat[index] < 0)}`)
      await mobile.click('#mobile-tab-manage')
      await mobile.waitForSelector('[data-management-nav="tasks"]', { visible: true })
      await mobile.click('[data-management-nav="tasks"]')
      await mobile.waitForSelector('[data-tasks-view]', { visible: true })
      await mobile.click('#mobile-tab-sessions')
      for (const id of showcase) await openFromLink(mobile, id)
    } finally {
      await phone.close()
    }

    // A file link's menu answers from the recorded files. Open in new tab would leave the
    // recorded data for the static site, so the demo doesn't offer it.
    await page.evaluate(() => localStorage.setItem('foxwarm_timeline_view_v1', 'detailed'))
    await page.reload({ waitUntil: 'networkidle0' })
    await page.evaluate(() => { location.hash = '#tab/chat:gallery/files' })
    const fileLink = '[data-chat-timeline="committed"] a.foxwarm-code-link[data-code-label$="revenue-by-plan.png"]'
    await page.waitForFunction(() => [...document.querySelectorAll('[data-chat-timeline="committed"] .foxwarm-tool-card')].some(card => card.textContent.includes('revenue-by-plan.png')), { timeout: 15000 })
    if (!await page.$(fileLink)) {
      const card = await page.evaluateHandle(() => [...document.querySelectorAll('[data-chat-timeline="committed"] .foxwarm-tool-card')].find(card => card.textContent.includes('revenue-by-plan.png')))
      await card.evaluate(element => element.scrollIntoView({ block: 'center' }))
      await (await card.$('.foxwarm-tool-header-toggle')).click()
    }
    await page.waitForSelector(fileLink, { visible: true })
    await page.$eval(fileLink, element => element.scrollIntoView({ block: 'center' }))
    await page.click(fileLink)
    await page.waitForFunction(() => { const view = document.querySelector('[role="menu"] [data-context-menu-key="view"]'); return view && !view.disabled }, { timeout: 5000 })
    const menuKeys = await page.$$eval('[role="menu"] [data-context-menu-key]', items => items.map(item => item.dataset.contextMenuKey))
    assert.deepEqual(menuKeys, ['view', 'code', 'download', 'copy'])
    await page.click('[role="menu"] [data-context-menu-key="view"]')
    await page.waitForFunction(() => document.querySelector('[data-image-preview] img')?.naturalWidth > 0, { timeout: 10000 })
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-image-preview]'))

    // A write action is refused with the read-only notice and changes nothing.
    await page.evaluate(() => { location.hash = '#tab/chat:gallery/markdown' })
    await page.waitForSelector('[role="textbox"][aria-label="Message"]')
    await page.click('[role="textbox"][aria-label="Message"]')
    await page.type('[role="textbox"][aria-label="Message"]', 'Hello from the demo')
    await page.click('button[aria-label="Send message"]')
    await page.waitForFunction(() => document.getElementById('foxwarm-demo-notice')?.textContent === 'Demo mode — read-only' && document.getElementById('foxwarm-demo-notice').style.opacity === '1', { timeout: 5000 })

    // Proposals: nothing open and review off everywhere; turning review on is refused like
    // the other writes and leaves the switch off.
    const noticeShown = () => page.waitForFunction(() => document.getElementById('foxwarm-demo-notice')?.style.opacity === '1', { timeout: 5000 })
    await page.evaluate(() => { document.getElementById('foxwarm-demo-notice').style.opacity = '0'; location.hash = '#tab/system:proposals' })
    await page.waitForSelector('[data-proposals-empty] [data-proposal-open-settings]', { visible: true })
    await page.click('[data-proposal-open-settings]')
    const reviewSwitch = '[data-proposal-agent-panel] [data-proposal-setting="review"]'
    await page.waitForSelector(reviewSwitch, { visible: true })
    await page.click(reviewSwitch)
    await noticeShown()
    assert.equal(await page.$eval(reviewSwitch, node => node.getAttribute('aria-checked')), 'false')

    // The Session panel reads the subtree from the recorded rows and question views.
    await page.evaluate(() => { location.hash = '#tab/chat:tidepool/release' })
    await page.waitForSelector('[data-session-panel-toggle]')
    await page.click('[data-session-panel-toggle]')
    // Both children have finished, so they sit behind "Show finished".
    await page.waitForSelector('[data-session-panel="tidepool/release"] [data-session-panel-finished]', { timeout: 10000 })
    await page.click('[data-session-panel-finished]')
    await page.waitForSelector('[data-session-panel="tidepool/release"] [data-session-panel-child="tidepool/release_changelog"]', { timeout: 10000 })
    assert.ok(await page.$('[data-session-panel-child="tidepool/release_prorate-audit"]'))
    await page.evaluate(() => { location.hash = '#tab/chat:gallery/questions' })
    await page.waitForSelector('[data-session-panel="gallery/questions"] [data-session-panel-own-requests]', { timeout: 10000 })
    await page.click('[data-session-panel-toggle]')
    await page.waitForFunction(() => !document.querySelector('[data-session-panel]'))

    // Overview shows the recorded moment as a quiet installation: Agents and their Sessions
    // counted, nothing in flight.
    await page.click('[data-status-running]')
    await page.waitForSelector('[data-system-overview][data-overview-ready] .ov-quiet', { timeout: 10000 })
    assert.match(await page.$eval('.ov-quiet', node => node.textContent), /gallery/)

    // The WebUI logs the refused send as an ordinary failed request.
    assert.deepEqual(problems.filter(problem => !/Failed to send message \(403\)/.test(problem)), [])
  } finally {
    await browser.close()
    server.close()
    if (build.owned) await rm(build.dir, { recursive: true, force: true })
  }
})
