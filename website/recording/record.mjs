#!/usr/bin/env node
// Records one real run for the website hero, on a phone and a desktop at the same time.
//
//   node website/recording/record.mjs --lang zh --out <dir> [--takes 5] [--keep]
//
// Needs a Debug Main and CLI Node with the current WebUI (scripts/test/prepare-browser.mjs), DOTNET_ROOT,
// Chromium in FOXWARM_CHROMIUM and a Responses-compatible model (HERO_MODEL, HERO_MODEL_URL, HERO_MODEL_KEY).
// Four pages show the same run: phone and desktop, each in the light and the dark theme. The light phone
// types, sends and approves; the dark phone repeats the same gestures, but its two requests are answered
// with the light phone's responses, so the run receives one message and one approval.
// Frames keep their capture time; encode.mjs decides how fast they play. Nothing is reordered or redrawn.
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { BUILD_NODE, WEB_NODE, defaultModel, sleep, startScenario, token } from './scenario.mjs'

const puppeteer = createRequire(resolve(import.meta.dirname, '../../packages/webui/package.json'))('puppeteer-core')
const { values: options } = parseArgs({ options: { lang: { type: 'string' }, out: { type: 'string' }, takes: { type: 'string', default: '5' }, keep: { type: 'boolean', default: false } } })
if (!['zh', 'en'].includes(options.lang) || !options.out) throw new Error('Usage: record.mjs --lang zh|en --out <dir>')

export const PHONE = { width: 390, height: 700, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
export const DESKTOP = { width: 1000, height: 636, deviceScaleFactor: 2 }
// The product's default theme, chosen explicitly so a changed default doesn't change the picture unnoticed.
const THEME = 'foxwarm.foxwarm'
// Anything that identifies the recording machine must not reach the screen.
const forbidden = new RegExp(['/tmp', '/work', '/home', '/opt', '127\\.0\\.0', 'token=', 'sk-', hostname(), `\\b${userInfo().username}@`].join('|'))

async function openView(browser, scenario, { device, theme }) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.setViewport(device === 'phone' ? PHONE : DESKTOP)
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
  await page.evaluateOnNewDocument(values => { for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value) }, {
    foxwarm_locale_v1: scenario.text.locale,
    foxwarm_theme_selection_v3: JSON.stringify({ version: 3, themeId: THEME, lightThemeId: THEME, darkThemeId: THEME, colorMode: theme }),
    foxwarm_show_usage_badge_v1: 'false',
    foxwarm_show_inter_agent_messages_v1: 'false',
    foxwarm_timeline_view_v1: device === 'phone' ? 'grouped' : 'detailed',
  })
  await page.setCookie({ name: 'foxwarm_token', value: token, url: `${scenario.host.baseUrl}/` })
  await page.goto(`${scenario.host.baseUrl}/#session/${encodeURIComponent(scenario.sessionId)}`, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.foxwarm-chat-root [contenteditable="true"]', { visible: true })
  await page.evaluate(() => document.fonts.ready)
  await sleep(1200)
  return page
}

/** An invisible change: a still page paints nothing, and the last paint before it may have been the skipped one. */
const repaint = page => page.evaluate(async () => {
  const speck = document.createElement('div')
  speck.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:.01;background:#888'
  document.body.append(speck)
  await new Promise(done => setTimeout(done, 200))
  speck.remove()
})

// Without --force-device-scale-factor, Chromium's screencast ignores the page's scale and sends 1x frames.
/** Collects the frames Chromium paints, with their paint times. They are written after the run: saving them meanwhile slows Main's database. */
async function capture(page, directory) {
  const client = await page.createCDPSession()
  const frames = [], images = []
  client.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    client.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    frames.push({ file: `${String(frames.length).padStart(5, '0')}.jpg`, at: metadata.timestamp * 1000 })
    images.push(Buffer.from(data, 'base64'))
  })
  await client.send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 2 })
  await repaint(page)
  for (let attempt = 0; !frames.length; attempt++) { if (attempt > 40) throw new Error('No first frame was painted.'); await sleep(50) }
  return async () => {
    await client.send('Page.stopScreencast')
    await mkdir(directory, { recursive: true })
    for (const [index, { file }] of frames.entries()) await writeFile(join(directory, file), images[index])
    return frames
  }
}

/** A touch: a dot where the finger lands, as phone screen recorders show it, and the tap itself. */
async function tap(page, selector) {
  const element = await page.waitForSelector(selector, { visible: true, timeout: 10000 })
  const box = await element.boundingBox()
  await page.evaluate(({ x, y }) => {
    const dot = document.createElement('div')
    dot.style.cssText = `position:fixed;z-index:99999;pointer-events:none;left:${x - 22}px;top:${y - 22}px;width:44px;height:44px;border-radius:50%;background:#f16b2266;border:2px solid #f16b22`
    document.body.append(dot)
    dot.animate([{ transform: 'scale(.5)', opacity: 0 }, { transform: 'scale(1)', opacity: 1, offset: .35 }, { transform: 'scale(1.25)', opacity: 0 }], { duration: 700, easing: 'ease-out' }).onfinish = () => dot.remove()
  }, { x: box.x + box.width / 2, y: box.y + box.height / 2 })
  await sleep(260)
  await element.tap()
}

/** Answers the second phone's message and approval requests with the first phone's responses. */
async function mirror(source, target) {
  const pattern = /\/api\/sessions\/[^/]+\/(message|approvals\/[^/]+)$/
  const answers = new Map(), waiting = new Map()
  const kind = url => pattern.exec(new URL(url).pathname)?.[1].split('/')[0]
  const answerFor = key => answers.has(key) ? Promise.resolve(answers.get(key)) : new Promise(done => waiting.set(key, done))
  source.on('response', async response => {
    const key = response.request().method() === 'POST' && kind(response.url())
    if (!key) return
    const answer = { status: response.status(), contentType: 'application/json', body: await response.text() }
    answers.set(key, answer); waiting.get(key)?.(answer)
  })
  await target.setRequestInterception(true)
  target.on('request', async request => {
    const key = request.method() === 'POST' && kind(request.url())
    if (key) await request.respond(await answerFor(key))
    else await request.continue()
  })
}

async function take(directory) {
  const scenario = await startScenario({ lang: options.lang, model: defaultModel })
  const { host, sessionId, text } = scenario
  const path = `/sessions/${encodeURIComponent(sessionId)}`
  const browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--hide-scrollbars', '--force-device-scale-factor=2', '--font-render-hinting=none', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] })
  const marks = {}
  const mark = name => { marks[name] ??= Date.now(); console.log(`  ${name} ${((marks[name] - (marks.ready ?? marks[name])) / 1000).toFixed(1)}s`) }
  try {
    const views = {}
    for (const device of ['phone', 'desktop']) for (const theme of ['light', 'dark']) views[`${device}-${theme}`] = await openView(browser, scenario, { device, theme })
    const phones = [views['phone-light'], views['phone-dark']], desktops = [views['desktop-light'], views['desktop-dark']]
    await mirror(...phones)
    const stops = {}
    for (const [name, page] of Object.entries(views)) stops[name] = await capture(page, join(directory, name))
    const both = (pages, action) => Promise.all(pages.map(action))
    const inspect = async () => {
      for (const page of Object.values(views)) {
        const shown = await page.evaluate(() => document.body.innerText)
        const found = forbidden.exec(shown)
        if (found) throw new Error(`The screen shows ${JSON.stringify(shown.slice(Math.max(0, found.index - 60), found.index + 60))}`)
        if (/Attempt \d+ failed|次请求失败/.test(shown)) throw new Error('A model request was retried.')
      }
      for (const page of phones) {
        const messages = await page.evaluate(() => document.querySelector('.foxwarm-chat-messages')?.innerText ?? '')
        if (messages.split(text.message).length > 2) throw new Error('A phone shows the message twice.')
      }
    }

    mark('ready')
    await sleep(700)
    await both(phones, page => page.tap('.foxwarm-chat-root [contenteditable="true"]'))
    for (const character of text.message) { await both(phones, page => page.keyboard.sendCharacter(character)); await sleep(options.lang === 'zh' ? 55 : 14) }
    await both(phones, repaint)
    await sleep(200)
    mark('typed')
    await sleep(300)
    // Both phones give the message one ID, so the second recognizes it when the run reports it back.
    const messageId = randomUUID()
    await both(phones, page => page.evaluate(id => {
      const original = crypto.randomUUID
      crypto.randomUUID = () => id
      window.restoreRandomUUID = () => { crypto.randomUUID = original }
    }, messageId))
    const posted = both(phones, page => page.waitForRequest(request => request.method() === 'POST' && /\/message$/.test(new URL(request.url()).pathname), { timeout: 15000 }))
    await both(phones, page => tap(page, `button[aria-label="${options.lang === 'zh' ? '发送消息' : 'Send message'}"]`))
    mark('sent')
    await posted
    await both(phones, page => page.evaluate(() => window.restoreRandomUUID()))

    const overlap = { started: 0 }
    let split = false, idle = 0
    for (const deadline = Date.now() + 180000; ;) {
      if (Date.now() > deadline) throw new Error('The run did not finish in three minutes.')
      await sleep(300)
      await inspect()
      const tree = await host.api('GET', `${path}/subtree`)
      const child = node => tree.sessions.find(session => session.currentNode === node)
      if (tree.sessions.length > 2) throw new Error('More than two child Sessions.')
      if (!split && child(WEB_NODE) && child(BUILD_NODE)) {
        split = true
        mark('delegated')
        // Someone at the desk opens both child Sessions side by side.
        await both(desktops, async page => {
          for (const node of [WEB_NODE, BUILD_NODE]) {
            await (await page.waitForSelector(`[data-session-id="${child(node).id}"]`, { visible: true, timeout: 5000 })).click({ clickCount: 2 })
            await sleep(250)
          }
          await (await page.waitForSelector(`button[title="${options.lang === 'zh' ? '用当前标签页向右拆分' : 'Split right with active tab'}"]`, { timeout: 5000 })).click()
          await sleep(250)
          await page.click(`button[aria-label^="${options.lang === 'zh' ? '收起侧栏' : 'Collapse sidebar'}"]`)
        })
        await sleep(300)
        mark('split')
      }
      if (split && child(WEB_NODE).busy && child(BUILD_NODE).busy) overlap.started ||= Date.now()
      else if (overlap.started && !overlap.ended) overlap.ended = marks.reported = Date.now()
      const requests = tree.requests.flatMap(request => request.approvals.map(approval => ({ ...approval, sessionId: request.sessionId })))
      if (requests.length && !marks.approved) {
        if (requests.some(request => request.sessionId !== sessionId)) throw new Error('A child Session asked for the approval.')
        await both(phones, page => page.waitForSelector('[data-approval-decision="approve"]', { visible: true }))
        mark('approval')
        await sleep(2600)
        await inspect()
        await both(phones, page => tap(page, '[data-approval-decision="approve"]'))
        mark('approved')
      } else if (requests.length && Date.now() - marks.approved > 3000) throw new Error('A second approval was requested.')
      const root = (await host.api('GET', `${path}/state`)).session
      idle = marks.approved && !root.busy && !tree.sessions.some(session => session.busy) ? idle + 1 : 0
      if (idle === 1) marks.answered = Date.now()
      if (idle > 4) break
    }
    console.log(`  answered ${((marks.answered - marks.ready) / 1000).toFixed(1)}s`)
    await sleep(2000)
    await both(Object.values(views), repaint)
    await sleep(200)
    mark('end')
    await inspect()
    const frames = {}
    for (const [name, stop] of Object.entries(stops)) frames[name] = await stop()
    // Where each child Session sits on the desktop, so a narrow page can show one whole pane at a time.
    const panes = await desktops[0].evaluate(() => [...document.querySelectorAll('[data-pane-id]')].map(pane => { const { left, width } = pane.getBoundingClientRect(); return { left, width } }).sort((a, b) => a.left - b.left))
    if (panes.length !== 2) throw new Error(`Expected two panes, found ${panes.length}.`)
    const answer = await phones[0].evaluate(() => document.querySelector('.foxwarm-chat-messages')?.innerText ?? '')
    const status = (await fetch('http://localhost:8080/')).status
    if (status !== 200) throw new Error(`The site still answers ${status}.`)
    const together = (overlap.ended - overlap.started) / 1000
    if (!(together > 3)) throw new Error(`Both machines worked together for only ${together}s.`)
    await writeFile(join(directory, 'take.json'), JSON.stringify({ lang: options.lang, model: defaultModel.name, recordedAt: new Date(marks.ready).toISOString(), marks, together, panes, answer, frames }, null, 1))
    return answer
  } finally {
    await browser.close().catch(() => {})
    await scenario.close({ keep: options.keep })
  }
}

const out = resolve(options.out)
await mkdir(out, { recursive: true })
for (let number = 1; ; number++) {
  const working = join(out, 'working')
  await rm(working, { recursive: true, force: true })
  console.log(`Take ${number}`)
  try {
    const answer = await take(working)
    const name = `take-${(await readdir(out)).filter(entry => entry.startsWith('take-')).length + 1}`
    await rename(working, join(out, name))
    console.log(`Kept ${join(out, name)}\n${answer}`)
    break
  } catch (error) {
    console.log(`  discarded: ${error.message}`)
    if (number >= Number(options.takes)) throw error
  }
}
