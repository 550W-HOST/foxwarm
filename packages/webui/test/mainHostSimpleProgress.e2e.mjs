import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, restingBox, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

// Simple mode's plain progress on a real Main with a scripted Responses provider: an Activity
// read as plain steps, plain live status, long work and asking for what's done after a Stop,
// other topics marked as working or new with a notice when one finishes, the web-search note in
// the prompt of a model without search and the Web search badge in model settings.
// The English run always runs. With FOXWARM_SCREENSHOT_DIR set, both languages run with their
// own conversations and write desktop and phone screenshots.

const shots = screenshotDir(import.meta.url)
const textOf = item => (item.content || []).map(part => part.text || '').join('')
const reasoning = (id, text) => ({ type: 'reasoning', id, summary: [{ type: 'summary_text', text }] })
const message = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
const DESKTOP = { width: 1280, height: 800, deviceScaleFactor: 1 }
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const SEARCH_FALLBACK = 'ctl skill run web-search'
const HEADING = 'Inspecting directory setup'

// What the people and the model say, per language; the model's own summaries follow the user.
const CONTENT = {
  en: {
    topics: { mail: 'Friendlier email', think: 'Weekly report', hold: 'Food essay', stopped: 'Reading notes', trip: 'Weekend trip page' },
    asks: { colour: 'Pick colours for the page.', colourQuestion: 'Which colours should the page use?', mail: 'Make this email friendlier.', mailAgain: 'Now make it a little shorter.', think: "Sort out this week's report.", hold: 'Write a long essay about regional food.', stopped: 'Tidy up my reading notes.', trip: 'Make a small page for a weekend trip to Shaoxing, with an itinerary and a budget.' },
    steps: ['Check the working folder', 'See which computers are available', 'Look up train fares', 'Check that the page opens'],
    collecting: 'Collect the recipes',
    replies: { mail: 'Done, the email is friendlier now.', trip: 'The page is ready: a two-day trip with an itinerary and a budget.', held: 'All done.', partial: 'Here is what I finished: the recipe list. The essay itself is still missing.' },
  },
  'zh-CN': {
    topics: { mail: '请假邮件改客气', think: '整理周报', hold: '中国各地美食长文', stopped: '读书笔记整理', trip: '绍兴周末小网页' },
    asks: { colour: '给网页挑一套配色。', colourQuestion: '网页用哪套配色？', mail: '帮我把这封请假邮件改得客气一点。', mailAgain: '再改短一点。', think: '帮我整理这周的周报。', hold: '写一篇介绍中国各地美食的长文。', stopped: '帮我整理读书笔记。', trip: '帮我做一个小网页，介绍从上海出发的绍兴两天一夜周末行程和预算。' },
    steps: ['查看工作文件夹', '查看有哪些电脑可用', '查询上海到绍兴的高铁票价', '检查网页能否正常打开'],
    collecting: '收集各地菜谱',
    replies: { mail: '好的，邮件已经改得更客气了。', trip: '网页做好了：两天一夜的行程、交通和预算都在里面。', held: '都做好了。', partial: '这是已经做好的部分：各地菜谱清单。长文本身还没写。' },
  },
}

function mockProvider(content, askForResults) {
  const held = [], prompts = []
  let sequence = 0
  const scripts = {
    page: [
      [reasoning('rs1', `**${HEADING}**\n\nCheck the environment first.`), functionCall('p1', 'exec', { summary: content.steps[0], command: 'pwd' })],
      [functionCall('p2', 'ctl', { command: 'node list', summary: content.steps[1] })],
      [functionCall('p3', 'exec', { summary: content.steps[2], command: 'echo "HTTPError 403" >&2; exit 3' })],
      [functionCall('p4', 'write', { filePath: 'shaoxing-trip.html', content: '<!doctype html><title>Trip</title>\n' })],
      [functionCall('p5', 'exec', { summary: content.steps[3], command: 'test -f shaoxing-trip.html && echo ok' })],
      [message(content.replies.trip)],
    ],
    hold: [
      [reasoning('rs1', `**${HEADING}**\n\nCheck the environment first.`), functionCall('h1', 'exec', { summary: content.collecting, command: 'echo recipes' })],
      'hold',
    ],
    think: ['hold'],
    slow: ['hold'],
    quick: [[reasoning('rq', `**${HEADING}**\n\nRead the email first.`), message(content.replies.mail)]],
    ask: [[functionCall('a1', 'ask_user', { questions: [{ question: content.asks.colourQuestion, options: [{ label: 'A' }, { label: 'B' }] }] })]],
  }
  const server = createServer(async (request, response) => {
    // Model settings ask a provider for its list, which this one doesn't have.
    if (request.method !== 'POST') { response.writeHead(404).end(); return }
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw), history = responsesHistory(body)
    prompts.push(JSON.stringify(body.input?.[0] ?? ''))
    const users = history.filter(item => item.role === 'user').map(textOf)
    const complete = output => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'progress-' + (++sequence), output, usage: { input_tokens: 1200, output_tokens: 180 } } }) + '\n\n')
      response.end()
    }
    if (users.at(-1)?.includes(askForResults)) return complete([message(content.replies.partial)])
    const key = [...users.join('\n').matchAll(/DEMO-([a-z]+)/g)].at(-1)?.[1] || 'quick'
    const script = scripts[key] || scripts.quick
    const outputs = history.filter(item => item.type === 'function_call_output').length
    const step = script[Math.min(outputs, script.length - 1)]
    if (step === 'hold') { held.push({ key, done: () => complete([message(content.replies.held)]) }); return }
    complete(step)
  })
  return {
    prompts,
    release(key) { for (const item of held.splice(0).filter(entry => { if (entry.key !== key) { held.push(entry); return false } return true })) item.done() },
    heldCount: key => held.filter(entry => entry.key === key).length,
    async start() { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return 'http://127.0.0.1:' + server.address().port },
    async stop() { while (held.length) held.shift().done(); await new Promise(done => server.close(done)) },
  }
}

async function shot(page, name) {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  await sleep(300)
  await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false })
}

async function scenario(locale) {
  const content = CONTENT[locale]
  const [timeline, status, simple, composer] = await Promise.all(['timeline', 'status', 'simple', 'composer'].map(area => catalog(area, locale)))
  const askForResults = status.text('status.plain.askForResultsMessage')
  const provider = mockProvider(content, askForResults), baseUrl = await provider.start()
  const fixture = await createHostFixture('simple-progress-' + locale)
  const route = id => '/api/sessions/' + encodeURIComponent(id)
  const history = async id => (await fixture.api('GET', route(id) + '/history')).body
  const said = (id, text) => until(async () => (await history(id)).messages?.some(row => row.role === 'model' && row.parts?.some(part => typeof part.text === 'string' && part.text.includes(text))), id + ' says ' + text, 30000)
  const send = async (id, key, text) => assert.equal((await fixture.api('POST', route(id) + '/message', { text: `DEMO-${key} ${text}` })).status, 202)
  const topic = async sessionId => {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    await fixture.api('POST', route(created.body.sessionId) + '/name', { name: content.topics[sessionId] })
    return created.body.sessionId
  }
  try {
    await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    apiKey: synthetic-progress\n    models:\n      - wire\n      - id: searching\n        webSearch: true\n`)
    await fixture.start()
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    const mail = await topic('mail')
    await send(mail, 'quick', content.asks.mail)
    await said(mail, content.replies.mail)
    const think = await topic('think')
    await send(think, 'think', content.asks.think)
    const hold = await topic('hold')
    await send(hold, 'hold', content.asks.hold)
    const stopped = await topic('stopped')
    await send(stopped, 'hold', content.asks.stopped)
    const trip = await topic('trip')
    await send(trip, 'page', content.asks.trip)
    await said(trip, content.replies.trip)
    await until(async () => provider.heldCount('hold') === 2 && provider.heldCount('think') === 1, 'held requests')

    // The fallback command reaches a model without native search in its memory snapshot.
    assert(provider.prompts.some(prompt => prompt.includes(SEARCH_FALLBACK)), 'the search fallback reaches the model')

    const page = await fixture.openApp()
    page.on('dialog', dialog => { void dialog.accept() })
    const open = async (id, viewport = DESKTOP) => {
      // A background tab renders no frames, so clicks and screenshots would wait for ever.
      await page.bringToFront()
      await page.setViewport(viewport)
      await page.evaluate((id, locale) => {
        localStorage.setItem('foxwarm_simple_topic_v1', id)
        localStorage.setItem('foxwarm_locale_v1', locale)
      }, id, locale)
      await page.reload({ waitUntil: 'networkidle0' })
      await waitForWebUiReady(page)
      await page.waitForSelector(`[data-simple-app] .foxwarm-chat-root[data-chat-session-id="${id}"]`, { timeout: 15000 })
      await sleep(500)
    }

    // An Activity reads as plain steps: no tool names, reasoning or token counts.
    await open(trip)
    const toggle = await page.waitForSelector('[data-activity-toggle="top"]')
    assert(await toggle.evaluate((node, text) => node.textContent.includes(text), timeline.text('timeline.activity.steps', { count: 5 })))
    await toggle.click()
    await page.waitForSelector('[data-plain-steps]')
    const steps = await page.$$eval('[data-plain-step]', items => items.map(item => [item.getAttribute('data-plain-step'), item.textContent]))
    assert.deepEqual(steps.map(([state]) => state), ['done', 'done', 'failed', 'done', 'done'])
    assert(steps[1][1].startsWith(content.steps[1]))
    assert.equal(steps[2][1], content.steps[2] + timeline.text('timeline.plain.state.failed'))
    assert(steps[3][1].startsWith(timeline.text('timeline.plain.change', { name: 'shaoxing-trip.html' })))
    const details = await page.$eval('[data-activity-details]', node => node.textContent)
    for (const hidden of ['exec', 'node list', HEADING, 'token']) assert(!details.includes(hidden), hidden + ' stays out of the steps')
    for (const [device, viewport] of shots ? [['desktop', DESKTOP], ['phone', PHONE]] : []) {
      await open(trip, viewport)
      await page.click('[data-activity-toggle="top"]')
      await page.waitForSelector('[data-plain-steps]')
      await shot(page, `${locale}-${device}-activity-steps`)
    }

    // The live status: the step's own summary, or a plain stage instead of a decorative caption.
    await open(hold)
    await until(async () => await page.$eval('[data-runtime-caption]', node => node.textContent).catch(() => '') === content.collecting, 'hold shows its step')
    await open(think)
    await until(async () => await page.$eval('[data-plain-caption]', node => node.textContent).catch(() => '') === status.text('status.plain.thinking'), 'think shows thinking')
    assert.equal(await page.$('button[data-runtime-caption]'), null, 'no technical details')

    // Long work: a page whose clock runs 11 minutes ahead.
    const shifted = await page.browser().newPage()
    await shifted.evaluateOnNewDocument(() => { const real = Date.now.bind(Date); Date.now = () => real() + 11 * 60_000 })
    for (const [device, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
      await shifted.bringToFront()
      await shifted.setViewport(viewport)
      await shifted.goto(page.url(), { waitUntil: 'networkidle0' })
      await shifted.evaluate((id, locale) => { localStorage.setItem('foxwarm_simple_topic_v1', id); localStorage.setItem('foxwarm_locale_v1', locale) }, hold, locale)
      await shifted.reload({ waitUntil: 'networkidle0' })
      const hint = await shifted.waitForSelector('[data-long-running-hint]', { timeout: 15000 })
      const text = await hint.evaluate(node => node.textContent)
      assert([11, 12].some(count => text === status.text('status.plain.longRunning', { count })), text)
      await shot(shifted, `${locale}-${device}-long-work`)
      // It starts where the text of a reply does.
      const left = async (selector, start) => {
        await shifted.waitForFunction((selector, start) => [...document.querySelectorAll(selector)].some(element => element.textContent.startsWith(start)), { timeout: 15000 }, selector, start)
        await restingBox(shifted, selector)
        return await shifted.evaluate((selector, start) => {
          const element = [...document.querySelectorAll(selector)].find(element => element.textContent.startsWith(start)), range = document.createRange()
          range.selectNodeContents(element)
          return Math.round(range.getClientRects()[0].left)
        }, selector, start)
      }
      const hintLeft = await left('[data-long-running-hint]', '')
      await shifted.evaluate(id => localStorage.setItem('foxwarm_simple_topic_v1', id), trip)
      await shifted.reload({ waitUntil: 'networkidle0' })
      await shifted.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${trip}"] .foxwarm-assistant-message-card p`)
      const replyLeft = await left('.foxwarm-assistant-message-card p', content.replies.trip.slice(0, 5))
      console.log(`${locale} ${device}: hint ${hintLeft}, reply ${replyLeft}`)
      assert.equal(hintLeft, replyLeft, `${device}: the hint is in line with the replies`)
    }
    await shifted.close()

    // A reply without steps keeps its line and its text, with nothing to open.
    await open(mail)
    await page.waitForSelector('[data-timeline-activity]')
    assert.equal(await page.$('[data-timeline-activity] [data-activity-toggle]'), null)

    // Work started in one topic that finishes while another is open: it shows as working, then
    // as new with a notice, a dot and a count. The topic was seen up to the request.
    await send(mail, 'slow', content.asks.mailAgain)
    await until(async () => provider.heldCount('slow') === 1, 'mail is working')
    const latest = async () => (await fixture.api('GET', '/api/session-list/topics?limit=20')).body.sessions.find(row => row.id === mail).latestMessageSeq
    await until(async () => await page.evaluate((key, id) => JSON.parse(localStorage.getItem(key) || '{}')[id], 'foxwarm_simple_seen_seq_v1', mail) === await latest(), 'mail is seen up to the request')
    // The sidebar lists the topics with their marks.
    await page.waitForSelector(`[data-simple-topic="${think}"]`)
    await page.click(`[data-simple-topic="${think}"]`)
    await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${think}"]`)
    await until(async () => await page.$eval(`[data-simple-topic="${mail}"] [data-simple-topic-mark]`, node => node.getAttribute('data-simple-topic-mark')).catch(() => null) === 'running', 'mail is marked working', 20000)
    assert.equal(await page.$eval(`[data-simple-topic="${hold}"] [data-simple-topic-mark]`, node => node.getAttribute('data-simple-topic-mark')), 'running')
    provider.release('slow')
    await page.waitForSelector('[data-simple-topic-notice="done"]', { timeout: 25000 })
    assert(await page.$eval('[data-simple-topic-notice]', (node, text) => node.textContent.includes(text), simple.text('simple.notice.done', { name: content.topics.mail })))
    await page.waitForSelector(`[data-simple-topic="${mail}"] [data-simple-topic-mark="new"]`)
    assert.match(await page.title(), /^\(1\) /)
    await shot(page, `${locale}-desktop-topic-finished`)
    await page.click('[data-simple-topic-notice-open]')
    await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${mail}"]`)
    await until(async () => !(await page.title()).startsWith('('), 'the count clears once the topic is open')
    assert.equal(await page.$(`[data-simple-topic="${mail}"] [data-simple-topic-mark]`), null)
    if (shots) {
      // The marks on a phone: the topic finishes once more while another is open.
      await open(think, PHONE)
      await send(mail, 'slow', content.asks.mailAgain)
      await until(async () => provider.heldCount('slow') === 1, 'mail is working again')
      provider.release('slow')
      // On a phone, ☰ carries a dot; the drawer shows the marks.
      await page.waitForSelector('[data-simple-drawer-open] [data-simple-attention]', { timeout: 25000 })
      await page.click('[data-simple-drawer-open]')
      await page.waitForSelector(`[data-simple-topic="${mail}"] [data-simple-topic-mark="new"]`)
      await shot(page, `${locale}-phone-topic-marks`)
      await page.click('[data-simple-drawer-scrim]')
      await open(mail)
    }

    // Model settings mark the models that search the web.
    await page.click('[data-simple-account-card]')
    await page.click('[data-simple-menu-model]')
    await page.waitForSelector('[data-model-row="local/searching"] [data-model-web-search]', { timeout: 15000 })
    assert.equal(await page.$('[data-model-row="local/wire"] [data-model-web-search]'), null)
    await shot(page, `${locale}-desktop-model-web-search`)
    await page.click('[data-simple-setup-close]')
    await page.waitForSelector('[data-simple-setup]', { hidden: true })

    // After a Stop, one action asks for what's done as an ordinary message.
    await open(stopped)
    await page.click(`button[aria-label="${composer.text('composer.stop')}"]`)
    const ask = await page.waitForSelector('[data-ask-for-results]', { timeout: 20000 })
    assert.equal(await ask.evaluate(node => node.textContent), status.text('status.plain.askForResults'))
    assert(await page.$eval('[data-activity-toggle="top"]', (node, text) => node.textContent.includes(text), timeline.text('timeline.activity.steps', { count: 1 })))
    for (const [device, viewport] of shots ? [['desktop', DESKTOP], ['phone', PHONE]] : []) {
      await open(stopped, viewport)
      await page.waitForSelector('[data-ask-for-results]')
      await shot(page, `${locale}-${device}-stopped`)
    }
    await open(stopped)
    await page.click('[data-ask-for-results]')
    await said(stopped, content.replies.partial)

    // Background work that waits for an answer: its topic needs the user, ahead of working.
    const asking = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'trip-colours', parentSessionId: trip })
    assert.equal(asking.status, 200, JSON.stringify(asking.body))
    // Settings is open with an unsaved model draft, so its notice and the topic's stand together.
    await page.click('[data-simple-account-card]')
    await page.click('[data-simple-menu-model]')
    await page.click(await page.waitForSelector('[data-provider-add-models="local"]:not(:disabled)').then(() => '[data-provider-add-models="local"]'))
    await page.waitForSelector('[data-add-list-status]:not([data-add-list-status="loading"])')
    await page.type('[data-add-model-filter]', 'unsaved')
    await page.click('[data-add-custom-model]')
    await page.click(await page.waitForSelector('[data-add-confirm]:not(:disabled)').then(() => '[data-add-confirm]'))
    await page.waitForSelector('[data-add-provider-dialog]', { hidden: true })
    await chooseManagementSection(page, 'appearance')
    await page.waitForSelector('[data-models-draft-notice]')
    await send(asking.body.sessionId, 'ask', content.asks.colour)
    await page.waitForSelector('[data-simple-topic-notice="waiting"]', { timeout: 25000 })
    for (const [device, viewport] of [['desktop', DESKTOP], ['phone', { width: PHONE.width, height: PHONE.height }]]) {
      // Widths only: turning touch emulation on reloads the page and drops the draft.
      await page.setViewport(viewport)
      await sleep(300)
      assert(await page.evaluate(() => {
        const [first, second] = ['[data-models-draft-notice]', '[data-simple-topic-notice]'].map(selector => document.querySelector(selector).getBoundingClientRect())
        return first.bottom <= second.top || second.bottom <= first.top
      }), `${device} notices overlap`)
      // On a phone the page starts below both.
      if (device === 'phone') assert(await page.evaluate(() => document.querySelector('[data-simple-setup]').getBoundingClientRect().top
        >= document.querySelector('[data-notice-stack]').getBoundingClientRect().bottom), 'notices cover the page')
      await shot(page, `${locale}-${device}-two-notices`)
    }
    await page.setViewport(DESKTOP)
    await page.click('[data-models-draft-notice] [data-notice-close]')
    await page.click('[data-simple-setup-close]')
    await page.waitForSelector('[data-simple-setup]', { hidden: true })
    assert(await page.$eval('[data-simple-topic-notice]', (node, text) => node.textContent.includes(text), simple.text('simple.notice.waiting', { name: content.topics.trip })))
    await page.waitForSelector(`[data-simple-topic="${trip}"] [data-simple-topic-mark="waiting"]`)
    await shot(page, `${locale}-desktop-topic-waiting`)
    // An ordinary message the person sent, in its channel wrapper.
    const typed = (await history(stopped)).messages.filter(row => row.role === 'user' && row.__meta?.clientMessageId).at(-1)
    assert.equal(typed.__meta.sender.kind, 'administrator')
    assert(typed.parts.some(part => part.system?.includes('\n' + askForResults + '\n')), JSON.stringify(typed))
  } catch (error) {
    console.error(fixture.output?.slice(-4000))
    throw error
  } finally {
    await fixture.cleanup()
    await provider.stop()
  }
}

test('simple mode shows plain progress, long work and finished topics', () => scenario('en'))
test('the same in Chinese, for screenshots', { skip: !shots && 'runs with FOXWARM_SCREENSHOT_DIR' }, () => scenario('zh-CN'))
