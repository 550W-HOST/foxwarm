#!/usr/bin/env node
// How a review or fact-promotion run went, in the administrator WebUI against an owned Main: a
// two-batch fact promotion followed while it runs, its instruction parts fetched on demand, a
// produced proposal opened beside it, the fact-review Session's list of runs, a manual review
// opened from the Session's result bar, a run whose requests are gone, and the same on a phone.
// FOXWARM_SCREENSHOT_DIR=<dir> also saves screenshots, in FOXWARM_PROPOSALS_LOCALE (en, zh-CN)
// and FOXWARM_PROPOSALS_THEME (light, dark). All data is fictional.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url) || ''
const locale = process.env.FOXWARM_PROPOSALS_LOCALE || 'en'
const theme = process.env.FOXWARM_PROPOSALS_THEME || 'light'
const suffix = `${locale}${theme === 'dark' ? '-dark' : ''}`
const t = await catalog('proposals', locale)
const prepare = async page => {
  await page.evaluateOnNewDocument(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
}
const fixture = await createHostFixture('review-process', {
  onPage: page => { void page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 }); void prepare(page) },
})
const AGENT = 'harbor', SESSION = 'harbor/build', FACTS = 'harbor/fact-review'
const MEMORY = '# Harbor\n\n- Release notes live in docs/releases.\n- Ask before publishing a release.\n'
const failures = [], held = Promise.withResolvers(), release = Promise.withResolvers()
const fence = value => '```json\n' + JSON.stringify(value) + '\n```'
const message = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
const thought = text => ({ type: 'reasoning', id: 'rs_' + text.length, summary: [{ type: 'summary_text', text }] })
const pendingFacts = text => [...text.matchAll(/fact:([0-9a-f]{24}) \[pending\]/g)].map(match => match[1])

let factRequests = 0
const provider = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.stringify(JSON.parse(raw).input)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const complete = output => response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'process-' + Date.now(), output, usage: { input_tokens: 9000, output_tokens: 420 } } }) + '\n\n')
    if (input.includes('Fact promotion for the Agent family')) {
      const step = factRequests++, facts = pendingFacts(input)
      if (step === 0) complete([thought('**Checking what is written down**\n\nThe build rule recurs. I need the current memory file.'),
        { type: 'function_call', call_id: 'read-memory', name: 'ctl', arguments: JSON.stringify({ command: 'memory read MEMORY.md' }) }])
      else if (step === 1) complete([message('I would add the build rule.')])
      else if (step === 2) {
        const build = facts.filter(hash => input.includes(`fact:${hash} [pending] (environment`))
        const rest = facts.filter(hash => !build.includes(hash))
        complete([message(fence({
          proposals: [{ kind: 'memory', target: { agent: AGENT, file: 'MEMORY.md' }, rule: 'Build the site with `make site` before previewing a page.', reason: 'Two sessions previewed stale pages.', confidence: 'high',
            edits: [{ oldText: '- Release notes live in docs/releases.\n', newText: '- Release notes live in docs/releases.\n- Build the site with `make site` before previewing a page.\n' }], evidence: build.map(hash => 'fact:' + hash) }],
          covered: [{ facts: rest.slice(0, 2).map(hash => 'fact:' + hash), where: 'harbor/memory/MEMORY.md' }],
          dropped: [{ facts: rest.slice(2).map(hash => 'fact:' + hash), reason: 'State of one piece of work.' }],
        }))])
      } else {
        held.resolve(); await release.promise
        complete([message(fence({ proposals: [], none: 'Nothing else recurs.', dropped: [{ facts: facts.map(hash => 'fact:' + hash), reason: 'State of one piece of work.' }] }))])
      }
    } else if (input.includes('Review for lasting lessons.')) complete([thought('Nothing here would trip up another session.'), message(fence({ proposals: [], none: 'Routine work without friction.' }))])
    else complete([message('The install page is ready.')])
  } catch (error) { failures.push(String(error.stack || error)); response.end() }
})
provider.listen(0, '127.0.0.1'); await once(provider, 'listening')

const python = (file, script, value) => execFileSync(process.platform === 'win32' ? 'python' : 'python3',
  ['-c', 'import sqlite3,json,sys\nc=sqlite3.connect(sys.argv[1],timeout=10)\nv=json.loads(sys.argv[2])\n' + script + '\nc.commit()', join(fixture.data, 'state', file), JSON.stringify(value)])
const insertFacts = (session, block, facts) => python('archive-store.sqlite',
  "c.execute(\"INSERT INTO archive_blocks(session_id,agent,id,level,source_kind,source_start,source_end,raw_start_seq,raw_end_seq,summary,memory_facts_json,created_at) VALUES(?,?,?,1,'message',1,4,1,4,'Summary.',?,?)\",(v['session'],v['agent'],v['block'],json.dumps(v['facts']),v['at']))",
  { session, agent: AGENT, block, facts, at: Date.now() })

let page
const shotOn = async (target, name) => {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  await new Promise(done => setTimeout(done, 300))
  await target.screenshot({ path: join(shots, `${name}-${suffix}.png`), captureBeyondViewport: false })
}
const clickOn = async (target, selector) => { await target.waitForSelector(selector, { visible: true }); await target.$eval(selector, node => node.scrollIntoView({ block: 'center' })); await target.click(selector) }
const click = selector => clickOn(page, selector)
const textIn = (selector, target = page) => target.$eval(selector, node => node.textContent || '')
const runs = async query => (await fixture.api('GET', '/api/proposals/runs?agent=' + AGENT + query)).body.runs

try {
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:' + provider.address().port, apiKey: 'synthetic-process-provider',
    models: [{ id: 'wire', pricing: { cached: 1, input: 5, output: 25, cacheWrite: 5, cacheWrite12h: 5 } }] } } }))
  await fixture.start()
  assert.equal((await fixture.api('POST', '/api/agents', { agentId: AGENT })).status, 201)
  await mkdir(join(fixture.data, 'agents', AGENT, 'memory'), { recursive: true })
  await writeFile(join(fixture.data, 'agents', AGENT, 'memory', 'MEMORY.md'), MEMORY)
  assert.equal((await fixture.api('POST', '/api/sessions', { agentId: AGENT, sessionId: 'build' })).status, 200)
  assert.equal((await fixture.api('PUT', `/api/proposals/agents/${AGENT}/settings`, { review: true })).status, 200)
  // One recurring lesson, and enough one-off facts for a second batch.
  const lesson = { kind: 'environment', text: 'Previews show the last build: run `make site` first.', attributedTo: 'assistant' }
  insertFacts(SESSION, 1, [lesson, ...Array.from({ length: 64 }, (_, index) => ({ kind: 'fact', text: `Page ${index + 1} of the install guide was drafted.`, attributedTo: 'assistant' }))])
  insertFacts('harbor/preview', 1, [lesson])
  assert.equal((await fixture.api('POST', `/api/proposals/agents/${AGENT}/facts`)).status, 200)
  await held.promise
  const factRun = (await runs('&kind=facts'))[0]

  page = await fixture.openApp()
  const texts = []
  page.on('request', request => { const url = new URL(request.url()); if (url.pathname.endsWith('/text')) texts.push(url.searchParams.get('part')) })
  // From the Agent's runs, while the second batch waits for its answer.
  await click('[data-sidebar-nav="proposals"]')
  await click('[data-proposal-settings-open]')
  await click(`[data-proposal-run-process="${factRun.id}"]`)
  await page.waitForSelector(`[data-review-run="${factRun.id}"][data-review-run-status="running"]`, { visible: true })
  await page.waitForSelector('[data-review-batch="1"] [data-review-waiting]', { visible: true })
  assert.equal(await page.$('[data-review-batch="0"] [data-review-answer]'), null)
  await click('[data-review-batch="0"] > button')
  await page.waitForSelector('[data-review-batch="0"] [data-review-answer="final"]', { visible: true })
  await shotOn(page, '01-running')
  const first = await textIn('[data-review-batch="0"]')
  assert(first.includes('I would add the build rule.') && first.includes(t.text('proposals.process.answerReturned')), first)
  assert(first.includes('Build the site with make site before previewing a page.'), first)
  assert(await page.$('[data-review-batch="0"] [data-model-thread-card="reasoning"]'))
  assert(await page.$('[data-review-batch="0"] [data-review-conversation] [data-usage-badge]'))
  assert(first.includes('memory read'), first)

  // The answered batch and the result arrive without a reload.
  release.resolve()
  await page.waitForSelector('[data-review-run-status="done"]', { visible: true, timeout: 30000 })
  await page.waitForSelector('[data-review-batch="1"] [data-review-answer="final"]', { visible: true })
  assert.equal(await page.$('[data-review-waiting]'), null)
  assert.match(await textIn('[data-review-batch="1"]'), /Nothing else recurs\./)
  const head = await textIn('.review-run-head')
  assert(head.includes('local/wire') && head.includes('4') && head.includes('$'), head)
  assert(head.includes(t.text('proposals.run.new', { count: 1 })), head)
  await page.$eval('.tasks-main', node => { node.scrollTop = 0 })
  await shotOn(page, '02-finished')

  // Nothing long is fetched until its part opens.
  assert.deepEqual(texts, [])
  await click('[data-review-batch="0"] [data-review-part="facts"] > button')
  await page.waitForSelector('[data-review-batch="0"] [data-review-part="facts"] [data-review-part-text]', { visible: true })
  assert.match(await textIn('[data-review-part="facts"] [data-review-part-text]'), /^Facts:\n- fact:/)
  assert.deepEqual(texts, ['facts'])
  await shotOn(page, '03-instruction')
  await click('[data-review-batch="0"] [data-review-part="facts"] > button')
  await click('[data-review-batch="0"] [data-review-answer="final"] [data-review-part="covered"] > button')
  assert.match(await textIn('[data-review-answer="final"] [data-review-part="covered"]'), /Page \d+ of the install guide was drafted\./)
  await shotOn(page, '04-answer')

  // The proposal opens beside the process; Back returns to the settings it was opened from.
  await click('[data-review-run-proposal]')
  await page.waitForSelector('[data-proposal-detail] [data-proposal-actions]', { visible: true })
  assert(await page.$('[data-review-run]'))
  await shotOn(page, '05-proposal-beside')
  await click('[data-review-run-back]')
  await page.waitForSelector(`[data-proposal-agent-panel="${AGENT}"]`, { visible: true })
  assert.equal(await page.$('[data-review-run]'), null)

  // The fact-review Session names its purpose and lists the runs.
  await page.evaluate(value => window.foxwarmTest.switchToSession(value), FACTS)
  await page.waitForSelector(`[data-fact-review-run="${factRun.id}"]`, { visible: true })
  assert.equal(await page.$('[data-chat-empty]'), null)
  await shotOn(page, '06-fact-review-session')
  await click(`[data-fact-review-run="${factRun.id}"]`)
  await page.waitForSelector(`[data-review-run="${factRun.id}"]`, { visible: true })
  assert.deepEqual((await fixture.api('GET', '/api/sessions/' + encodeURIComponent(FACTS) + '/history')).body.messages, [])

  // A manual review: the Session's own messages are counted, not repeated.
  const path = '/api/sessions/' + encodeURIComponent(SESSION)
  assert.equal((await fixture.api('POST', path + '/message', { text: 'Preview the new install page.' })).status, 202)
  await until(async () => (await fixture.api('GET', path + '/history')).body.messages.some(row => row.parts?.some(part => part.text === 'The install page is ready.')), 'the turn')
  await page.evaluate(value => window.foxwarmTest.switchToSession(value), SESSION)
  await page.click(`[data-session-id="${SESSION}"]`, { button: 'right' })
  await click('[data-context-menu-key="review"]')
  await page.waitForSelector('[data-session-review-result="done"]', { visible: true, timeout: 30000 })
  await click('[data-session-review-process]')
  await page.waitForSelector('[data-review-history]', { visible: true })
  const reviewRun = (await runs('&kind=review'))[0]
  assert(await page.$(`[data-review-run="${reviewRun.id}"]`))
  const review = await textIn('[data-review-run]')
  assert(review.includes('Routine work without friction.') && !review.includes('Preview the new install page.'), review)
  await shotOn(page, '07-review')

  // On a phone: the list, the process, and the page header's Back.
  const phone = await page.browser().newPage()
  await phone.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await prepare(phone)
  await phone.goto(fixture.origin + '/#tab/chat:' + FACTS, { waitUntil: 'networkidle0' })
  await phone.waitForSelector(`[data-fact-review-run="${factRun.id}"]`, { visible: true })
  const below = await phone.evaluate(() => document.querySelector('[data-fact-review-home]').getBoundingClientRect().top - document.querySelector('[data-mobile-chat-header]').getBoundingClientRect().bottom)
  assert(below >= -24, 'the list starts below the header: ' + below)
  await shotOn(phone, '08-phone-session')
  await clickOn(phone, `[data-fact-review-run="${factRun.id}"]`)
  await phone.waitForSelector('[data-review-answer="final"]', { visible: true })
  assert.equal(await phone.$('[data-review-run-back]'), null)
  assert(await phone.$eval('.tasks-main', node => node.scrollWidth - node.clientWidth <= 1))
  await shotOn(phone, '09-phone-process')
  await phone.$eval('[data-review-answer="final"]', node => node.scrollIntoView({ block: 'center' }))
  await shotOn(phone, '10-phone-answer')
  await clickOn(phone, '.mobile-management-section .mobile-header-circle')
  await phone.waitForSelector('[data-review-run]', { hidden: true })
  assert(await phone.$('[data-proposals-view]'))

  // Without its requests a run still shows its result, model and cost.
  python('llm-request-journal.sqlite', "c.execute('DELETE FROM llm_journal_requests WHERE purpose=?',(v,))", 'review-facts')
  await page.bringToFront()
  await page.evaluate(value => window.foxwarmTest.switchToSession(value), FACTS)
  await click(`[data-fact-review-run="${factRun.id}"]`)
  await page.waitForSelector('[data-review-run-empty="not-kept"]', { visible: true })
  const kept = await textIn('.review-run-head')
  assert(kept.includes('local/wire') && kept.includes('$') && kept.includes(t.text('proposals.run.new', { count: 1 })), kept)
  await shotOn(page, '11-not-kept')

  assert.deepEqual(failures, [])
  console.log('Review process flow passed')
} catch (error) {
  if (page) await page.screenshot({ path: '/tmp/review-process-failure.png', captureBeyondViewport: false }).catch(() => {})
  await fixture.retainDiagnostics()
  throw error
} finally {
  release.resolve()
  await fixture.cleanup()
  provider.closeAllConnections(); provider.close()
}
