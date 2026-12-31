// What a tool row says about its call, and how a step is reached, on a real Main with a scripted
// Responses provider: a parallel batch in Conversation (running, done, failed and its time before
// the results commit together), the status line that moves to a call still running, exit codes,
// output that only the log holds, summed edit counts, a timeline step that opens its Activity,
// and Open at message on a compacted message from the Search tab in Grouped.
// OUTCOMES_LOCALE=en|zh-CN, OUTCOMES_THEME=light|dark. Screenshots with FOXWARM_SCREENSHOT_DIR.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, requiredCompactOperations, until, sleep } from './mainHostFixture.mjs'
import { revealed, standIn, shot as capture } from './globalSearchHelpers.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const locale = process.env.OUTCOMES_LOCALE || 'en'
const mode = process.env.OUTCOMES_THEME || 'light'
const zh = locale === 'zh-CN'
const label = `${locale}-${mode}`
const theme = JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
let activePage
const fixture = await createHostFixture('tool-outcomes', {
  onPage: async page => {
    activePage = page
    await page.evaluateOnNewDocument(standIn)
    await page.evaluateOnNewDocument((theme, locale) => {
      if (!localStorage.getItem('foxwarm_timeline_view_v1')) localStorage.setItem('foxwarm_timeline_view_v1', 'conversation')
      if (!localStorage.getItem('foxwarm_mobile_timeline_view_v1')) localStorage.setItem('foxwarm_mobile_timeline_view_v1', 'conversation')
      localStorage.setItem('foxwarm_theme_selection_v3', theme)
      localStorage.setItem('foxwarm_locale_v1', locale)
    }, theme, locale)
  },
})
const shot = name => capture(activePage, shots, `${name}-${label}`)

const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const exec = (id, command) => call(id, 'exec', { command, summary: id, timeout: 60 })
const message = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
const batches = {
  PARALLEL: [
    // First, because a read waits for the commands before it.
    call('par-read', 'read', { filePath: 'missing.txt' }),
    exec('Run the test suite', 'until test -f release; do sleep 0.05; done'),
    exec('Build the docs', 'until test -f release-docs; do sleep 0.05; done'),
    exec('Show recent commits', 'sleep 1.2; echo commits'),
    exec('Count source lines', 'echo 42'),
  ],
  OUTPUT: [
    exec('Print the build log', 'seq -f "row %g of the synthetic build log" 1 4000; exit 3'),
    exec('Search for a name', 'grep absent notes.txt'),
    call('out-edit', 'edit', { filePath: 'notes.txt', edits: [{ oldText: 'one', newText: 'ONE\nONE AND A HALF' }, { oldText: 'three', newText: 'THREE' }] }),
    call('out-empty', 'edit', { filePath: 'empty.txt', edits: [] }),
  ],
}
batches.EARLY = [exec('Read the early log', 'sleep 1.5; echo early-step'), exec('Read another log', 'sleep 1.5; echo other-step')]
const failures = []
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const { input } = JSON.parse(raw)
    let output
    if (JSON.stringify(input).includes('COMPACTION STARTED:')) {
      const prompt = input.filter(row => row.role === 'user').flatMap(row => row.content || []).map(part => part.text || '').join('\n')
      output = [call('compact-plan', 'submit_compact_plan', { replaceAsBlocks: requiredCompactOperations(prompt, 'Earlier work.') })]
    } else {
      const name = input.filter(row => row.role === 'user').map(row => JSON.stringify(row.content).match(/RUN-([A-Z]+)|FILLER/)).filter(Boolean).at(-1)?.[1]
      output = !batches[name] ? [message('Plain reply. ' + 'Enough text to take a few lines. '.repeat(20))] : input.at(-1)?.type === 'function_call_output' ? [message(name + '-DONE')] : batches[name]
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.destroy(error) }
})

let failed = false
try {
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', apiKey: 'synthetic-model', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, asyncCompact: false, models: ['wire'] } } }))
  await writeFile(join(fixture.work, 'notes.txt'), 'one\ntwo\nthree\n')
  await fixture.start()
  const create = async name => {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: name })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const id = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(id)
    const history = async () => (await fixture.api('GET', route + '/history')).body
    return {
      id, history,
      send: async text => assert((await fixture.api('POST', route + '/message', { text })).status < 300),
      settled: text => until(async () => { const value = await history(); return !value.session?.busy && JSON.stringify(value.messages).includes(text) }, text, 60000),
    }
  }
  const page = await fixture.openApp()
  await page.setViewport({ width: 1440, height: 900 })
  await waitForWebUiReady(page)
  const open = async session => {
    await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), session.id)
    await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${session.id}"] [data-chat-timeline="committed"]`)
  }
  const rows = () => page.$$eval('[data-chat-timeline="committed"] .foxwarm-tool-card', cards => cards.map(card => ({
    text: card.querySelector('.foxwarm-tool-header').textContent, status: card.querySelector('[data-tool-row-status]')?.dataset.toolRowStatus ?? null,
    outcome: card.querySelector('[data-exec-outcome]')?.textContent ?? null, edits: card.querySelector('[data-edit-counts]')?.textContent ?? null,
  })))
  const row = (list, text) => list.find(item => item.text.includes(text))

  // A parallel batch in Conversation: each row says how its call stands before the batch commits.
  const work = await create('outcomes')
  await open(work)
  await work.send('RUN-PARALLEL')
  await (await page.waitForSelector('[data-activity-toggle][aria-expanded="false"]')).click()
  const live = await until(async () => {
    const list = await rows()
    return row(list, 'Show recent commits')?.text.match(/\ds|\dms/) && row(list, 'Run the test suite')?.status === 'running' && list
  }, 'the shorter call is done with its time')
  assert.equal(row(live, 'Show recent commits').status, 'done')
  assert.equal(row(live, 'missing.txt').status, 'failed')
  assert.equal(row(live, 'Count source lines').status, 'done')
  assert(!JSON.stringify((await work.history()).messages).includes('functionResponse'), 'no result is committed yet')
  // The status line names the call that still runs, not the last one that started.
  const caption = text => page.waitForFunction(text => document.querySelector('[data-runtime-caption]')?.textContent === text, { timeout: 10000 }, text)
  await caption('Build the docs' + (zh ? '· 还有 1 个在运行' : '· 1 more running'))
  await shot('parallel-running')
  await writeFile(join(fixture.work, 'release-docs'), '')
  await caption('Run the test suite')
  await writeFile(join(fixture.work, 'release'), '')
  await work.settled('PARALLEL-DONE')

  // Exit codes, shortened output and a batch of edits.
  await work.send('RUN-OUTPUT')
  await work.settled('OUTPUT-DONE')
  await until(() => page.$$eval('[data-activity-toggle][aria-expanded="false"]', buttons => { buttons.at(-1)?.click(); return buttons.length }), 'the second Activity')
  const done = await until(async () => { const list = await rows(); return row(list, 'Search for a name') && list }, 'the output rows')
  assert.equal(row(done, 'Print the build log').outcome, zh ? '退出码 3' : 'Exit code 3')
  assert.equal(row(done, 'Print the build log').status, null, 'a non-zero exit code is not a failed call')
  assert.equal(row(done, 'Search for a name').outcome, zh ? '退出码 1' : 'Exit code 1')
  assert.equal(row(done, 'notes.txt').edits, '-2/+3')
  assert.equal(row(done, 'empty.txt').status, 'failed', 'a refused edit without replacements shows like any failed call')
  await shot('exit-codes')
  await page.evaluate(() => [...document.querySelectorAll('.foxwarm-tool-card')].find(card => card.textContent.includes('Print the build log')).querySelector('.foxwarm-tool-header').click())
  const note = await page.waitForSelector('[data-output-log]')
  assert.match(await note.evaluate(element => element.textContent), zh ? /^另有 [\d,]+ 行在日志中打开日志$/ : /^[\d,]+ more lines in the logOpen log$/)
  await sleep(600)
  await page.mouse.move(800, 500)
  await page.mouse.wheel({ deltaY: await note.evaluate(element => element.getBoundingClientRect().top - 450) })
  await sleep(300)
  await shot('output-in-log')

  // A step in the timeline opens its Activity and highlights that call, not the Activity.
  await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
  await open(work)
  assert.equal((await rows()).length, 0, 'the Activities are folded again')
  const flashed = () => page.$eval('.fw-exec-link-flash', element => element.textContent).catch(() => '')
  const openStep = async (session, command) => {
    await page.evaluate(() => { location.hash = 'agents' })
    await chooseManagementSection(page, 'timeline')
    const key = `[data-waterfall-key="session|${session.id}"]`
    await (await page.waitForSelector(key)).evaluate(element => { if (element.getAttribute('aria-expanded') === 'false') element.querySelector('button').click() })
    await (await page.waitForFunction(command => [...document.querySelectorAll('[data-waterfall-row]')].find(item => item.textContent.includes(command)), {}, command)).click()
  }
  const view = () => page.evaluate(() => localStorage.getItem('foxwarm_timeline_view_v1'))
  const useView = async name => {
    await page.evaluate(name => localStorage.setItem('foxwarm_timeline_view_v1', name), name)
    await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
  }
  for (const name of ['conversation', 'grouped', 'detailed']) {
    if (name !== 'conversation') { await useView(name); await open(work) }
    await openStep(work, 'test -f release;')
    const text = await until(async () => (await flashed()).includes('Run the test suite') && flashed(), 'the step in ' + name, 15000)
    assert(!text.includes('Show recent commits'), 'only the one call is highlighted in ' + name)
    assert.equal(await view(), name)
    await sleep(500)
    await shot(name === 'conversation' ? 'timeline-step' : 'timeline-step-' + name)
    // The group it opened folds again like any other.
    if (name === 'grouped') {
      const group = await page.waitForSelector('[data-tool-group-expanded="true"]')
      await group.$eval('button', button => button.click())
      await page.waitForFunction(() => !document.querySelector('[data-tool-group-expanded="true"]'))
    }
  }

  // A compacted message found in the Search tab while the Chat shows Grouped.
  await useView('conversation')
  const old = await create('compacted')
  await old.send('RUN-EARLY'); await old.settled('EARLY-DONE')
  for (let turn = 10; turn < 50; turn++) { await old.send('FILLER ' + turn); await old.settled('FILLER ' + turn) }
  const early = (await old.history()).messages.find(item => JSON.stringify(item.parts).includes('FILLER 12')).__meta.seq
  await old.send('/compact')
  await until(async () => { const value = await old.history(); return !value.session?.busy && !value.messages.some(item => item.__meta?.seq === early) }, 'compacted', 30000)
  const recent = (await old.history()).messages.find(item => JSON.stringify(item.parts).includes('FILLER 49')).__meta.seq
  const search = async (seq, marker) => {
    await page.evaluate((sessionId, anchorSeq) => {
      window.__fullResults = [{ sessionId, anchorSeq }]
      location.hash = '#tab/search%3Atab_outcomes' + anchorSeq
    }, old.id, seq)
    const input = await until(async () => {
      for (const box of await page.$$('[data-history-query-input]')) if (await box.evaluate(element => element.checkVisibility({ visibilityProperty: true }))) return box
    }, 'the Search tab')
    await input.click(); await page.keyboard.type(marker); await page.keyboard.press('Enter')
    const button = await until(async () => {
      for (const item of await page.$$('[data-search-open-at-message]')) if (await item.evaluate(element => element.checkVisibility({ visibilityProperty: true }))) return item
    }, 'a search result')
    await button.click()
    await revealed(page, old.id, marker)
    return page.evaluate(() => localStorage.getItem('foxwarm_timeline_view_v1'))
  }
  await page.evaluate(() => localStorage.setItem('foxwarm_timeline_view_v1', 'grouped'))
  await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
  await open(old)
  assert.equal(await search(recent, 'FILLER 49'), 'grouped', 'a message this view can show keeps the view')
  assert.equal(await search(early, 'FILLER 12'), 'conversation')
  // The message lands clear of the Scroll to top button, which would cover its right end.
  await page.waitForSelector('[data-chat-scroll-button="top"]')
  await sleep(500)
  const [button, target] = await page.evaluate(() => [document.querySelector('[data-chat-scroll-button="top"]'), [...document.querySelectorAll('[data-chat-message-anchor-key]')].find(element => element.textContent.includes('FILLER 12'))].map(element => element.getBoundingClientRect().toJSON()))
  assert(target.top >= button.bottom, JSON.stringify({ button, target }))
  await shot('search-compacted')

  // A step of a compacted call: Conversation shows it, from either technical view, and the place
  // the reader left in that view doesn't pull the timeline back.
  for (const name of ['grouped', 'detailed']) {
    await useView(name)
    await openStep(old, 'echo early-step')
    await until(async () => { const text = await flashed(); return text.includes('Read the early log') && !text.includes('Read another log') }, 'the compacted step from ' + name, 15000)
    assert.equal(await view(), 'conversation')
    await sleep(1200)
    assert(await page.evaluate(() => {
      const card = [...document.querySelectorAll('.foxwarm-chat-root .foxwarm-tool-card')].find(item => item.textContent.includes('Read the early log')).getBoundingClientRect()
      return card.top >= 0 && card.bottom <= innerHeight
    }), 'the call stays in view')
  }
  await shot('timeline-step-compacted')

  // A jump whose history fails or comes late: Retry carries it on, going elsewhere gives it up.
  let historyReply = null
  await page.setRequestInterception(true)
  page.on('request', request => {
    if (historyReply && new URL(request.url()).pathname.endsWith('/history/conversation')) historyReply(request)
    else request.continue()
  })
  const fail = request => request.respond({ status: 503, contentType: 'application/json', body: '{}' })
  const late = request => setTimeout(() => request.continue().catch(() => {}), 3000)
  const retry = () => page.evaluateHandle(() => [...document.querySelectorAll('.foxwarm-chat-root [data-continuous-history] button')].find(button => button.checkVisibility()))
  const shown = text => page.evaluate(text => [...document.querySelectorAll('.foxwarm-chat-root .foxwarm-tool-card')].some(item => item.checkVisibility() && item.textContent.includes(text)), text)
  const stays = async (label, check, ms = 2500) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) assert(await check(), label)
  }
  for (const [name, reply] of [['failed', fail], ['late', late]]) {
    await useView('grouped')
    historyReply = reply
    await openStep(old, 'echo early-step')
    await page.waitForFunction(() => localStorage.getItem('foxwarm_timeline_view_v1') === 'conversation')
    if (name === 'failed') await until(async () => (await retry()).asElement(), 'the failed history', 10000)
    await open(work)
    historyReply = null
    await open(old)
    await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-root')].some(root => root.checkVisibility() && root.textContent.includes('Plain reply.')))
    await stays('a jump given up does not run later: ' + name, async () => !await flashed() && !await shown('Read the early log'), 4000)
  }
  await useView('grouped')
  historyReply = fail
  await openStep(old, 'echo early-step')
  await until(async () => (await retry()).asElement(), 'the failed history', 10000)
  historyReply = null
  // The page also retries by itself every second, which may take the button away first.
  await page.evaluate(button => button?.click(), await retry())
  await until(async () => (await flashed()).includes('Read the early log'), 'the jump after Retry', 15000)
  await stays('the retried jump stays', () => shown('Read the early log'), 1500)

  // Choosing another view after the failure gives the jump up too.
  const choose = async name => {
    await page.click(`.foxwarm-chat-root[data-chat-session-id="${old.id}"] [data-timeline-view-switch="${name}"]`)
    await page.waitForFunction(name => localStorage.getItem('foxwarm_timeline_view_v1') === name, {}, name)
  }
  await useView('grouped')
  historyReply = fail
  await openStep(old, 'echo early-step')
  await until(async () => (await retry()).asElement(), 'the failed history', 10000)
  await choose('detailed')
  historyReply = null
  await sleep(500)
  await choose('conversation')
  await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-root')].some(root => root.checkVisibility() && root.textContent.includes('Plain reply.')))
  await stays('a jump given up by choosing a view does not run later', async () => !await flashed() && !await shown('Read the early log'), 4000)

  // Of two steps asked for one after the other, the later one is shown.
  await useView('conversation')
  historyReply = late
  await openStep(old, 'echo early-step')
  await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${old.id}"]`)
  await openStep(old, 'echo other-step')
  historyReply = null
  await until(async () => (await flashed()).includes('Read another log'), 'the later step', 15000)
  await stays('the earlier step does not come back', async () => !(await flashed()).includes('Read the early log'), 4000)

  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
  await open(work)
  await until(() => page.$$eval('[data-activity-toggle][aria-expanded="false"]', buttons => { buttons.at(-1)?.click(); return buttons.length }), 'the Activity on a phone')
  await until(async () => row(await rows(), 'notes.txt'), 'the rows on a phone')
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await sleep(600)
  await shot('phone-exit-codes')
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'Tool rows show each outcome and steps open in place', label }))
} catch (error) {
  failed = true
  if (shots && activePage) await shot('failure').catch(() => {})
  console.error('Main output:\n' + (fixture.output ?? '').slice(-3000))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
