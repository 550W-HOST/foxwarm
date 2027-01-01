#!/usr/bin/env node
// Proposals in the administrator WebUI against an owned Main: turn review on for an Agent, review a
// Session from its menu, then accept, accept after a rebase confirmation, edit then accept and
// reject the proposals it produced; a second review shows in another tab and after a reload, and
// is cancelled from that tab's review bar. Opening Sessions reads no per-Session review state.
// FOXWARM_SCREENSHOT_DIR=<dir> also saves screenshots, in FOXWARM_PROPOSALS_LOCALE (en, zh-CN)
// and FOXWARM_PROPOSALS_THEME (light, dark). All data is fictional.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { catalog } from './i18nCatalog.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url) || ''
const locale = process.env.FOXWARM_PROPOSALS_LOCALE || 'en'
const theme = process.env.FOXWARM_PROPOSALS_THEME || 'light'
const suffix = `${locale}${theme === 'dark' ? '-dark' : ''}`
const t = await catalog('proposals', locale)
const checkCounts = (text, created, matched) => {
  assert.equal(text.includes(t.text('proposals.run.new', { count: created })), created > 0, text)
  assert.equal(text.includes(t.text('proposals.run.matched', { count: matched })), matched > 0, text)
}
const fixture = await createHostFixture('proposals', {
  onPage: page => {
    void page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })
    void page.evaluateOnNewDocument(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
    void page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
  },
})
const failures = [], reviews = []
let reviewMode = 'proposals', releaseReview
const providerError = 'Your credit balance is too low. Check your billing settings and add credits before trying again. Request ID: review-' + 'W'.repeat(80)
const textOf = item => (item.content || []).map(part => part.text || '').join('')
const final = text => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
const route = id => '/api/sessions/' + encodeURIComponent(id)
const memory = agent => join(fixture.data, 'agents', agent, 'memory', 'MEMORY.md')
const BASE_HARBOR = '# Harbor\n\n- Release notes live in docs/releases.\n- Ask before publishing a release.\n'
const BASE_DOCS = '# Harbor docs\n\n- Write headings in sentence case.\n- Keep code samples under 30 lines.\n'
const SESSION = 'harbor-docs/build'
const STATED = 'From now on, build the site before every preview.'

const proposals = [
  { kind: 'memory', target: { agent: 'harbor', file: 'MEMORY.md' }, rule: 'Build the site with `make site` before previewing a page.', reason: 'Two previews showed stale pages until the site was rebuilt.',
    edits: [{ oldText: '- Release notes live in docs/releases.\n', newText: '- Release notes live in docs/releases.\n- Build the site with `make site` before previewing a page.\n' }], basis: 'stated', quote: STATED, lasting: 'From now on', evidence: ['msg#1'] },
  { kind: 'memory', target: { agent: 'harbor-docs', file: 'MEMORY.md' }, rule: 'Split code samples longer than 30 lines.', reason: 'Long samples were cut off in the printed guide.',
    edits: [{ oldText: '- Keep code samples under 30 lines.\n', newText: '- Keep code samples under 30 lines; split longer ones into steps.\n' }], basis: 'repeated', evidence: ['msg#1', 'msg#2'] },
  { kind: 'note', target: { agent: 'harbor', file: 'docs/release-checklist.md' }, rule: 'Add a link check to the release checklist.', reason: 'A broken link shipped in the last release.',
    details: 'Add "Run the link checker" before "Tag the release".', basis: 'repeated', evidence: ['msg#1', 'msg#2'] },
]
// One of each remaining target: a skill's wrong sentence, a memory subdirectory and Foxwarm itself.
const targets = [
  { kind: 'skill', target: { agent: 'harbor-docs', skill: 'preview-site', path: 'SKILL.md' }, rule: 'Start the preview with `make preview`.', reason: 'The skill names a target that no longer exists.',
    edits: [{ oldText: 'Run `make serve` to start the preview.', newText: 'Run `make preview` to start the preview.' }], basis: 'wrong', quote: 'Run `make serve` to start the preview.', evidence: ['msg#2'] },
  { kind: 'memory', target: { agent: 'harbor-docs', file: 'projects/guide.md' }, rule: 'Check the printed guide after changing a page break.', reason: 'Two page breaks split a table.',
    edits: [{ oldText: '# guide\n', newText: '# guide\n\n- Check the printed guide after changing a page break.\n' }], basis: 'repeated', evidence: ['msg#1', 'msg#2'] },
  { kind: 'note', target: { agent: 'harbor-docs', component: 'ctl skill copy' }, rule: 'Copied scripts lose their executable bit.', reason: 'Every copied script had to be made executable by hand.',
    details: 'Keep the source file mode when a skill is copied to a Node.', basis: 'repeated', evidence: ['msg#1', 'msg#2'] },
]
// Notes for the Agent `main`, whose main Session has no prefix, and for one without a main Session.
const owners = ['main', 'archive'].map(agent => ({ kind: 'note', target: { agent, file: 'docs/release-checklist.md' }, rule: `Check the release list of ${agent}.`, reason: 'It was skipped twice.',
  details: 'Add a check.', basis: 'repeated', evidence: ['msg#1', 'msg#2'] }))

const provider = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw), input = body.input.filter(item => item.role === 'user').map(textOf).join('\n')
    if (input.includes('Review for lasting lessons.') && reviewMode === 'providerError') {
      await releaseReview.promise
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: providerError } }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const complete = output => { if (!response.writableEnded) { response.write('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'proposals-' + Date.now(), output, usage: { input_tokens: 90, output_tokens: 6 } } }) + '\n\n'); response.end() } }
    if (input.includes('Review for lasting lessons.')) {
      reviews.push(body)
      // The second review waits until it is cancelled.
      if (reviewMode === 'hold') { request.on('close', () => response.end()); return }
      if (reviewMode === 'none') await releaseReview.promise
      else await new Promise(done => setTimeout(done, shots ? 1500 : 300))
      const answer = reviewMode === 'match' ? { proposals: [{ ...proposals[2], evidence: ['msg#3', 'msg#4'] }] }
        : reviewMode === 'targets' ? { proposals: targets }
        : reviewMode === 'owners' ? { proposals: owners }
        : reviewMode === 'none' ? { proposals: [], none: 'No lasting lessons.' } : { proposals }
      complete(final(reviewMode === 'invalid' ? 'Invalid review' : '```json\n' + JSON.stringify(answer) + '\n```'))
      return
    }
    if (input.includes('PROP-TASK:shared') && body.tools?.length && !body.input.some(item => item.call_id === 'file-shared')) {
      complete([{ type: 'function_call', call_id: 'file-shared', name: 'ctl', arguments: JSON.stringify({
        command: 'skill propose preview SKILL.md --content @text --reason @why',
        values: { text: '# Preview\nBuild before previewing.', why: 'Share the preview steps.' },
      }) }])
      return
    }
    complete(final('Done: ' + ([...input.matchAll(/PROP-TASK:([a-z]+)/g)].at(-1)?.[1] || 'none')))
  } catch (error) { failures.push(String(error.stack || error)); if (!response.headersSent) response.writeHead(500); response.end() }
})
provider.listen(0, '127.0.0.1'); await once(provider, 'listening')

let page
const shotOn = async (target, name) => {
  if (!shots) return
  await mkdir(shots, { recursive: true })
  await new Promise(done => setTimeout(done, 250))
  await target.screenshot({ path: join(shots, `${name}-${suffix}.png`), captureBeyondViewport: false })
}
const shot = name => shotOn(page, name)
const click = async selector => { await page.waitForSelector(selector, { visible: true }); await page.click(selector) }
const textIn = selector => page.$eval(selector, node => node.textContent || '')
const stored = async id => (await fixture.api('GET', '/api/proposals/' + id)).body.proposal
const openDetail = async id => { await click(`[data-proposal-row="${id}"]`); await page.waitForSelector(`[data-proposal-detail="${id}"] [data-proposal-actions]`, { visible: true }) }
const notice = id => until(async () => (await page.$(`[data-proposal-detail="${id}"] [data-proposal-notice]`)) !== null, id + ' decision notice')

try {
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:' + provider.address().port, apiKey: 'synthetic-proposals-provider', models: ['wire'] } } }))
  await fixture.start()
  assert.equal((await fixture.api('POST', '/api/agents', { agentId: 'harbor' })).status, 201)
  assert.equal((await fixture.api('POST', '/api/agents', { agentId: 'harbor-docs', inheritAgent: 'harbor' })).status, 201)
  for (const [agent, text] of [['harbor', BASE_HARBOR], ['harbor-docs', BASE_DOCS]]) {
    await mkdir(join(fixture.data, 'agents', agent, 'memory'), { recursive: true }); await writeFile(memory(agent), text)
  }
  const site = join(fixture.data, 'site'), skill = join(fixture.data, 'agents', 'harbor-docs', 'skills', 'preview-site')
  await mkdir(join(site, 'docs'), { recursive: true }); await writeFile(join(site, 'docs', 'release-checklist.md'), '1. Tag the release.\n')
  await mkdir(skill, { recursive: true })
  await mkdir(join(fixture.data, 'agents', 'harbor-docs', 'memory', 'projects'), { recursive: true }); await writeFile(join(fixture.data, 'agents', 'harbor-docs', 'memory', 'projects', 'guide.md'), '# guide\n')
  await writeFile(join(skill, 'SKILL.md'), '---\nname: preview-site\ndescription: Preview the site.\n---\n\nRun `make serve` to start the preview.\n')
  assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'harbor-docs', sessionId: 'build', cwd: site })).status, 200)
  const send = async key => {
    // Give the phone a scrollable history before its review bar opens.
    const steps = key === 'two' ? '\n' + Array.from({ length: 24 }, (_, i) => `${i + 1}. Preview example ${i + 1}.`).join('\n') : ''
    assert.equal((await fixture.api('POST', route(SESSION) + '/message', { text: 'PROP-TASK:' + key + ' Preview the new install page.' + (key === 'one' ? ' ' + STATED : '') + steps })).status, 202)
    await until(async () => {
      const history = (await fixture.api('GET', route(SESSION) + '/history')).body
      return !history.session.busy && history.messages.some(row => row.parts?.some(part => part.text === 'Done: ' + key))
    }, key + ' turn')
  }
  await send('one')

  page = await fixture.openApp()
  const reviewReads = []
  const recordReads = (target, label) => target.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' && /^\/api\/sessions\/[^/]+\/review$/.test(path)) reviewReads.push(label + ' ' + path)
  })
  recordReads(page, 'first')
  // Switching Sessions adds no review read: running reviews come with the installation-wide summary.
  for (const id of ['harbor/main', 'harbor-docs/main', SESSION]) {
    await page.evaluate(value => window.foxwarmTest.switchToSession(value), id)
    await page.waitForFunction(value => decodeURIComponent(location.hash).endsWith(value), {}, id)
    await page.waitForNetworkIdle({ idleTime: 300, timeout: 10000 }).catch(() => {})
  }
  assert.deepEqual(reviewReads, [])
  // The navigation entry opens an empty view that says review is off and offers settings.
  await click('[data-sidebar-nav="proposals"]')
  await page.waitForSelector('[data-proposals-empty] [data-proposal-open-settings]', { visible: true })
  await shot('01-empty-review-off')
  await click('[data-proposal-open-settings]')
  await page.waitForSelector('[data-proposal-agent-panel]', { visible: true })
  await click('[data-proposal-agent-select]')
  await page.waitForSelector('[data-select-list] [role="option"]', { visible: true })
  await page.$$eval('[data-select-list] [role="option"]', options => options.find(option => option.textContent.trim() === 'harbor-docs').click())
  await page.waitForSelector('[data-proposal-agent-panel="harbor-docs"] [data-proposal-review-off]', { visible: true })
  await click('[data-proposal-agent-panel="harbor-docs"] [data-proposal-setting="review"]')
  await until(async () => (await fixture.api('GET', '/api/proposals/agents/harbor-docs')).body.review === true, 'review on')
  await page.waitForSelector('[data-proposal-agent-panel="harbor-docs"] [data-proposal-setting="review"][aria-checked="true"]')

  // Review the Session from its menu; the review bar shows the run and then its proposals.
  await page.click(`[data-session-id="${SESSION}"]`, { button: 'right' })
  await click('[data-context-menu-key="review"]')
  await page.waitForSelector('[data-session-review="running"]', { visible: true })
  await shot('02-review-running')
  await page.waitForSelector('[data-session-review-show]', { visible: true, timeout: 30000 })
  // The finished review's result is the one per-Session read.
  assert.equal(reviewReads.length, 1, reviewReads.join(', '))
  const firstRun = (await fixture.api('GET', route(SESSION) + '/review')).body.runs[0]
  assert.equal(firstRun.outcome?.reason, 'completed')
  assert.equal(firstRun.proposals, 3)
  checkCounts(await textIn('[data-session-review-result="done"]'), 3, 0)
  assert.equal(await textIn('[data-session-review-show]'), t.text('proposals.run.viewNew'))
  await shot('03-review-finished')
  await click('[data-session-review-show]')
  await page.waitForSelector('[data-proposal-run-filter]', { visible: true })
  const open = (await fixture.api('GET', '/api/proposals?status=open')).body.proposals
  assert.equal(open.length, 3, JSON.stringify(open))
  const byRule = prefix => open.find(item => item.rule.startsWith(prefix)).id
  const [build, split, note] = [byRule('Build the site'), byRule('Split code'), byRule('Add a link check')]
  await click('[data-proposal-status="open"]')
  await page.waitForSelector('[data-proposal-run-filter]', { hidden: true })
  await click('[data-sidebar-nav="management"]')
  await page.waitForSelector('[data-system-overview]', { visible: true })
  await click('[data-sidebar-nav="proposals"]')
  await page.waitForSelector(`[data-proposal-group="harbor"] [data-proposal-row="${build}"]`)
  assert.equal(await page.$('[data-proposal-run-filter]'), null, 'returning does not replay the completed review jump')
  await page.waitForSelector(`[data-proposal-group="harbor-docs"] [data-proposal-row="${split}"]`)
  // Code spans in a rule show as inline code, without their backticks.
  const ruleCode = sel => page.$eval(sel, node => ({ text: node.textContent, code: [...node.querySelectorAll('code.proposals-inline-code')].map(code => [code.textContent, getComputedStyle(code).backgroundColor]) }))
  const rowRule = await ruleCode(`[data-proposal-row="${build}"] .proposals-row-rule`)
  assert.equal(rowRule.text, 'Build the site with make site before previewing a page.')
  assert.equal(rowRule.code.length, 1); assert.equal(rowRule.code[0][0], 'make site')
  assert.notEqual(rowRule.code[0][1], 'rgba(0, 0, 0, 0)')
  await openDetail(build)
  assert.deepEqual((await ruleCode(`[data-proposal-detail="${build}"] [data-proposal-rule]`)).code.map(([text]) => text), ['make site'])
  assert.match(await textIn('[data-proposal-reaches]'), /harbor, harbor-docs/)
  await page.waitForSelector(`[data-proposal-detail="${build}"] [data-proposal-evidence="msg#1"]`)
  // Titles say what accepting does and to which file; the user's words stand beside them.
  const title = (id, key, object) => textIn(`[data-proposal-row="${id}"] [data-proposal-title]`).then(text => assert.equal(text, `${t.text(key)} · ${object}`))
  await title(build, 'proposals.act.memoryAdd', 'MEMORY.md')
  await title(split, 'proposals.act.memoryEdit', 'MEMORY.md')
  await title(note, 'proposals.act.projectFile', 'docs/release-checklist.md')
  assert.equal(await textIn(`[data-proposal-row="${build}"] [data-proposal-quote]`), `${t.text('proposals.basis.stated')} · ${t.text('proposals.quote', { text: STATED })}`)
  assert.equal(await textIn(`[data-proposal-detail="${build}"] [data-proposal-quote]`), STATED)
  assert((await textIn(`[data-proposal-detail="${build}"] [data-proposal-basis="stated"]`)).includes(t.text('proposals.basis.stated')))
  // Notes stand apart from direct changes and name the Session that would do the work.
  assert.deepEqual(await page.$$eval('[data-proposal-group="harbor"] [data-proposal-notes] [data-proposal-row]', rows => rows.map(row => row.dataset.proposalRow)), [note])
  assert.deepEqual(await page.$$eval('[data-proposal-group="harbor"] [data-proposal-changes] [data-proposal-row]', rows => rows.map(row => row.dataset.proposalRow)), [build])
  assert((await textIn('[data-proposal-group="harbor"] [data-proposal-notes]')).includes(t.text('proposals.notes.hint', { session: 'harbor/main' })))
  await shot('04-proposals-detail')

  // The file changed elsewhere: accepting asks to confirm the change as it applies now.
  await writeFile(memory('harbor-docs'), BASE_DOCS.replace('- Write headings in sentence case.\n', '- Write headings in sentence case.\n- Link every new page from the docs index.\n'))
  await openDetail(split)
  await page.waitForSelector(`[data-proposal-detail="${split}"] [data-proposal-preview="rebase"]`, { visible: true })
  await click(`[data-proposal-detail="${split}"] [data-proposal-accept]`)
  await page.waitForSelector('[data-proposal-rebase-dialog]', { visible: true })
  // The backdrop dims the page with the theme's full overlay color, like the other confirmations.
  const backdrop = await page.$eval('[data-proposal-rebase-backdrop]', node => getComputedStyle(node).backgroundColor)
  const alpha = Number(/rgba?\([^)]*?,\s*([\d.]+)\)$/.exec(backdrop)?.[1] ?? 1)
  assert(alpha >= 0.5, 'backdrop ' + backdrop)
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-proposal-rebase-confirm')), true)
  assert.match(await textIn('[data-proposal-rebase-dialog]'), /Link every new page/)
  await shot('05-rebase-confirmation')
  await click('[data-proposal-rebase-confirm]')
  await notice(split)
  assert.equal((await stored(split)).status, 'accepted')
  assert.equal(await readFile(memory('harbor-docs'), 'utf8'), '# Harbor docs\n\n- Write headings in sentence case.\n- Link every new page from the docs index.\n- Keep code samples under 30 lines; split longer ones into steps.\n')

  // Edit then accept: a replacement that no longer matches is refused, then the edited text applies.
  await openDetail(build)
  await click(`[data-proposal-detail="${build}"] [data-proposal-edit]`)
  const input = `[data-proposal-detail="${build}"] [data-proposal-edit-input="0"]`
  await page.waitForSelector(input, { visible: true })
  await page.$eval(input, node => { node.focus(); node.select() })
  await page.keyboard.type('- Release notes live in docs/releases.\n- Run `make site` before previewing; the preview serves the last build.\n')
  await shot('06-edit-then-accept')
  await click(`[data-proposal-detail="${build}"] [data-proposal-edit-submit]`)
  await notice(build)
  const edited = await stored(build)
  assert.equal(edited.status, 'accepted'); assert.equal(edited.edited, true)
  assert.match(edited.appliedEdits[0].newText, /the preview serves the last build/)
  assert.match(await readFile(memory('harbor'), 'utf8'), /- Run `make site` before previewing; the preview serves the last build\.\n- Ask before/)
  await shot('07-edited-decision')

  // Reject the note with a reason.
  await openDetail(note)
  assert.equal(await textIn(`[data-proposal-detail="${note}"] [data-proposal-note-hint]`), t.text('proposals.notes.hint', { session: 'harbor/main' }))
  assert((await textIn(`[data-proposal-detail="${note}"] [data-proposal-root]`)).endsWith(site))
  await shot('07-note-detail')
  await click(`[data-proposal-detail="${note}"] [data-proposal-reject]`)
  await page.type(`[data-proposal-detail="${note}"] [data-proposal-reject-reason]`, 'The checklist already runs the link checker in CI.')
  await click(`[data-proposal-detail="${note}"] [data-proposal-reject-confirm]`)
  await notice(note)
  const rejected = await stored(note)
  assert.equal(rejected.status, 'rejected'); assert.equal(rejected.decisionNote, 'The checklist already runs the link checker in CI.')
  assert.equal(rejected.decidedBy, 'webui:administrator')
  await click(`[data-proposal-detail="${note}"] [data-proposal-close]`)
  await page.waitForSelector('[data-proposals-empty]', { visible: true })

  // A second review started here shows in another tab, and there again after a reload while it
  // runs; that tab cancels it, and both show the outcome.
  reviewMode = 'hold'
  const before = reviews.length
  await send('two')
  const other = await page.browser().newPage()
  await other.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await other.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
  recordReads(other, 'other')
  const openOther = async () => {
    await other.goto(fixture.origin + '/#tab/chat:' + SESSION, { waitUntil: 'networkidle0' })
    await other.waitForSelector('[data-mobile-chat-header]', { visible: true })
  }
  await openOther()
  // A background tab doesn't render; each step brings its page to the front.
  await page.bringToFront()
  await page.click(`[data-session-id="${SESSION}"]`, { button: 'right' })
  await click('[data-context-menu-key="review"]')
  await page.waitForSelector('[data-session-review-cancel]', { visible: true })
  assert.equal(await page.$eval('[data-session-review]', el => getComputedStyle(el).marginTop), '0px')
  await until(async () => reviews.length === before + 1, 'second review request')
  await other.bringToFront()
  await other.waitForSelector('[data-session-review="running"]', { visible: true })
  await openOther()
  await other.waitForSelector('[data-session-review="running"]', { visible: true })
  const checkPhoneBar = async () => {
    await other.waitForFunction(() => {
      const messages = document.querySelector('.foxwarm-chat-messages')
      return messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 2
    })
    const geometry = await other.evaluate(() => {
      const bar = document.querySelector('[data-session-review]')
      const header = document.querySelector('[data-mobile-chat-header]').getBoundingClientRect()
      const messages = document.querySelector('.foxwarm-chat-messages')
      return { top: bar.getBoundingClientRect().top, headerBottom: header.bottom,
        overflow: bar.scrollWidth - bar.clientWidth, bottomGap: messages.scrollHeight - messages.clientHeight - messages.scrollTop }
    })
    assert(geometry.top >= geometry.headerBottom && geometry.top <= geometry.headerBottom + 16, JSON.stringify(geometry))
    assert(geometry.overflow <= 1 && geometry.bottomGap <= 2, JSON.stringify(geometry))
  }
  await checkPhoneBar()
  await shotOn(other, '03-review-phone-running')
  await other.click('[data-session-review-cancel]')
  await other.waitForSelector('[data-session-review-result="cancelled"]', { visible: true, timeout: 30000 })
  await page.bringToFront()
  await page.waitForSelector('[data-session-review-result="cancelled"]', { visible: true, timeout: 30000 })
  const status = (await fixture.api('GET', route(SESSION) + '/review')).body
  assert.equal(status.running, false); assert.equal(status.runs[0].status, 'cancelled')
  assert.equal(status.runs[0].outcome?.reason, 'cancelled')
  checkCounts(await textIn('[data-session-review-result="cancelled"]'), 0, 0)

  // A rejected final answer leaves the range available and shows the reason in both views.
  reviewMode = 'invalid'
  await page.click(`[data-session-id="${SESSION}"]`, { button: 'right' })
  await click('[data-context-menu-key="review"]')
  await page.waitForSelector('[data-session-review-result="failed"]', { visible: true })
  const failed = (await fixture.api('GET', route(SESSION) + '/review')).body
  assert.equal(failed.reviewedThrough, status.reviewedThrough)
  assert.equal(failed.runs[0].outcome?.reason, 'invalidFormat')
  assert.ok(failed.runs[0].outcome?.diagnostic)
  const failedText = await textIn('[data-session-review-result="failed"]')
  assert(failedText.includes(t.text('proposals.run.reason.invalidFormat')))
  assert(!failedText.includes(failed.runs[0].outcome.diagnostic))
  await shot('03-review-failed')
  reviewMode = 'match'

  // A later review that repeats a rejected proposal creates nothing and reports the match.
  await page.click(`[data-session-id="${SESSION}"]`, { button: 'right' })
  await click('[data-context-menu-key="review"]')
  await page.waitForSelector('[data-session-review-result="done"]', { visible: true, timeout: 30000 })
  const matchedRun = (await fixture.api('GET', route(SESSION) + '/review')).body.runs[0]
  assert.equal(matchedRun.outcome?.reason, 'completed')
  assert.equal(matchedRun.outcome?.matched, 1)
  assert.equal(matchedRun.proposals, 0)
  const matchedText = await textIn('[data-session-review-result="done"]')
  checkCounts(matchedText, 0, 1)
  await shot('03-review-matched')
  // An explicit range also lets us repeat a completed review in the second tab.
  await other.bringToFront()
  const repeatReview = async (mode, result) => {
    reviewMode = mode
    releaseReview = Promise.withResolvers()
    assert.equal((await fixture.api('POST', route(SESSION) + '/review', { range: 'msg#1-2' })).status, 200)
    await other.waitForSelector('[data-session-review="running"]', { visible: true })
    await page.bringToFront()
    await page.waitForSelector('[data-session-review="running"]', { visible: true })
    await other.bringToFront()
    // The bar goes from running to the result without leaving in between, which would move the conversation.
    await other.evaluate(() => {
      window.reviewBarLeft = false
      window.reviewBarWatch = new MutationObserver(() => { if (!document.querySelector('[data-session-review]')) window.reviewBarLeft = true })
      window.reviewBarWatch.observe(document.body, { childList: true, subtree: true })
    })
    releaseReview.resolve()
    await other.waitForSelector(`[data-session-review-result="${result}"]`, { visible: true })
    assert.equal(await other.evaluate(() => { window.reviewBarWatch.disconnect(); return window.reviewBarLeft }), false)
    await checkPhoneBar()
    return (await fixture.api('GET', route(SESSION) + '/review')).body.runs[0]
  }
  const errorRun = await repeatReview('providerError', 'failed')
  assert.equal(errorRun.outcome.reason, 'failed')
  assert(errorRun.outcome.diagnostic.includes('credit balance'))
  const phoneError = await other.$eval('[data-session-review-result="failed"]', el => ({
    text: el.textContent, width: el.scrollWidth - el.clientWidth, height: el.clientHeight, full: el.scrollHeight,
  }))
  assert(phoneError.text.includes(errorRun.outcome.diagnostic))
  assert(phoneError.width <= 1 && phoneError.height <= 255, JSON.stringify(phoneError))
  if (phoneError.full > phoneError.height) {
    assert(await other.$eval('[data-session-review-result="failed"]', el => {
      el.scrollTop = el.scrollHeight
      const reachedEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 1
      el.scrollTop = 0
      return reachedEnd
    }))
  }
  await shotOn(other, '03-review-phone-error')
  await page.bringToFront()
  await page.waitForFunction(message => document.querySelector('[data-session-review-result="failed"]')?.textContent.includes(message), {}, errorRun.outcome.diagnostic)
  await shot('03-review-provider-error')
  await other.bringToFront()
  const emptyRun = await repeatReview('none', 'done')
  assert.equal(await other.$eval('[data-session-review-result="done"]', el => el.textContent), t.text('proposals.review.none'))
  await shotOn(other, '03-review-phone-none')
  await other.close()
  await page.bringToFront()
  await page.waitForFunction(expected => document.querySelector('[data-session-review-result="done"]')?.textContent === expected, {}, t.text('proposals.review.none'))
  await shot('03-review-none')
  reviewMode = 'hold'

  // The Agent's settings show the same reasons as the bar.
  await click('[data-sidebar-nav="proposals"]')
  await click('[data-proposal-status="accepted"]')
  await page.waitForSelector(`[data-proposal-row="${build}"]`, { visible: true })
  await click('[data-proposal-settings-open]')
  await page.waitForSelector('[data-proposal-agent-panel] [data-proposal-runs]', { visible: true })
  assert.equal(await page.$$eval('[data-proposal-run]', rows => rows.length), 6)
  const rowDetail = run => `[data-proposal-run-id="${run.id}"] .proposals-run-detail`
  assert.equal(await textIn(rowDetail(emptyRun)), t.text('proposals.review.none'))
  assert((await textIn(rowDetail(errorRun))).includes(errorRun.outcome.diagnostic))
  assert(await page.$eval(rowDetail(errorRun), el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1))
  const reason = rowDetail(failed.runs[0])
  assert((await textIn(reason)).includes(t.text('proposals.run.reason.invalidFormat')))
  assert(!(await textIn(reason)).includes(failed.runs[0].outcome.diagnostic))
  assert(await page.$eval(reason, el => el.scrollHeight <= el.clientHeight + 1))
  const matchedDetail = rowDetail(matchedRun)
  checkCounts(await textIn(matchedDetail), 0, 1)
  // A completed fact run without work must explain why the proposal count is zero.
  await click('[data-proposal-facts-run]')
  const facts = await until(async () => {
    const run = (await fixture.api('GET', '/api/proposals/agents/harbor-docs')).body.runs.find(run => run.kind === 'facts' && run.status === 'done')
    return run?.outcome ? run : null
  }, 'fact run')
  const factDetail = `[data-proposal-run-id="${facts.id}"] .proposals-run-detail`
  await page.waitForSelector(factDetail, { visible: true })
  assert.equal(facts.proposals, 0)
  assert.equal(facts.outcome.reason, 'noFacts')
  assert.equal(facts.outcome.reviewed, 0)
  assert.equal(facts.outcome.pending, 0)
  assert.equal(facts.outcome.matched, 0)
  const factText = await textIn(factDetail)
  assert.equal(factText, t.text('proposals.run.reason.noFacts'))
  await shot('08-agent-settings')
  if (shots) {
    const phonePage = await page.browser().newPage()
    await phonePage.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    await phonePage.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
    await phonePage.evaluateOnNewDocument(value => localStorage.setItem('foxwarm_locale_v1', value), locale)
    await phonePage.goto(fixture.origin, { waitUntil: 'networkidle0' })
    await phonePage.waitForSelector('#mobile-tab-manage', { visible: true })
    await phonePage.click('#mobile-tab-manage')
    await chooseManagementSection(phonePage, 'proposals')
    await phonePage.waitForSelector('[data-proposals-view][aria-busy="false"] [data-proposals-empty]', { visible: true })
    await phonePage.waitForSelector('[data-proposal-settings-open]', { visible: true })
    await phonePage.click('[data-proposal-settings-open]')
    await phonePage.waitForSelector(matchedDetail, { visible: true })
    assert.equal(await phonePage.$eval(factDetail, el => el.textContent), factText)
    await shotOn(phonePage, '08-agent-settings-phone')
    await phonePage.close()
    await page.bringToFront()
  }
  reviewMode = 'targets'
  assert.equal((await fixture.api('POST', route(SESSION) + '/review', { range: 'msg#1-2' })).status, 200)
  const filed = await until(async () => { const rows = (await fixture.api('GET', '/api/proposals?status=open')).body.proposals; return rows.length === 3 ? rows : null }, 'skill, subdirectory and Foxwarm proposals')
  const of = key => filed.find(item => key in item.target && item.target[key]).id
  const [fix, guide, defect] = [of('skill'), filed.find(item => item.kind === 'memory').id, of('component')]
  await click('[data-proposal-status="open"]')
  await page.waitForSelector(`[data-proposal-row="${defect}"]`, { visible: true })
  await title(fix, 'proposals.act.skillEdit', 'preview-site')
  await title(guide, 'proposals.act.memoryAdd', 'projects/guide.md')
  await title(defect, 'proposals.act.foxwarm', 'ctl skill copy')
  await openDetail(fix)
  assert.equal(await textIn(`[data-proposal-detail="${fix}"] [data-proposal-quote]`), targets[0].quote)
  await shot('10-skill-fix')
  await openDetail(defect)
  assert((await textIn(`[data-proposal-detail="${defect}"] [data-proposal-note-hint]`)).startsWith(t.text('proposals.report.hint')))
  await shot('10-foxwarm-problem')
  await page.evaluate(() => { window.copiedReport = ''; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedReport = text } } }) })
  await click(`[data-proposal-detail="${defect}"] [data-proposal-copy-report]`)
  await page.waitForFunction(() => window.copiedReport)
  const report = await page.evaluate(() => window.copiedReport)
  assert(report.startsWith('ctl skill copy: Copied scripts') && !report.includes(SESSION) && !report.includes('msg#'), report)
  {
    // On a phone the titles wrap instead of being cut, and nothing scrolls sideways.
    const phone = await page.browser().newPage()
    await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    await phone.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
    await phone.goto(fixture.origin, { waitUntil: 'networkidle0' })
    await phone.waitForSelector('#mobile-tab-manage', { visible: true })
    await phone.click('#mobile-tab-manage')
    await chooseManagementSection(phone, 'proposals')
    await phone.waitForSelector(`[data-proposal-row="${defect}"]`, { visible: true })
    assert(await phone.$$eval('[data-proposal-title]', nodes => nodes.length === 3 && nodes.every(node => node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().right <= innerWidth)))
    await shotOn(phone, '11-list-phone')
    await phone.click(`[data-proposal-row="${defect}"]`)
    await phone.waitForSelector(`[data-proposal-detail="${defect}"] [data-proposal-actions]`, { visible: true })
    assert(await phone.$eval(`[data-proposal-detail="${defect}"]`, node => node.scrollWidth <= node.clientWidth + 1))
    await shotOn(phone, '11-foxwarm-problem-phone')
    await phone.click(`[data-proposal-detail="${defect}"] [data-proposal-close]`)
    await phone.click(`[data-proposal-row="${fix}"]`)
    await phone.waitForSelector(`[data-proposal-detail="${fix}"] [data-proposal-actions]`, { visible: true })
    await shotOn(phone, '11-skill-fix-phone')
    await phone.close()
    await page.bringToFront()
  }
  for (const id of [fix, guide]) assert.equal((await fixture.api('POST', `/api/proposals/${id}/accept`, {})).body.outcome, 'applied')
  assert.equal(await readFile(join(fixture.data, 'agents', 'harbor-docs', 'memory', 'projects', 'guide.md'), 'utf8'), targets[1].edits[0].newText)
  assert.equal((await fixture.api('POST', `/api/proposals/${defect}/reject`, {})).status, 200)
  {
    // A note starts with its Agent's main Session. An Agent without one has the person choose, and
    // the empty selector stays quiet.
    assert.equal((await fixture.api('POST', '/api/agents', { agentId: 'archive' })).status, 201)
    assert.equal((await fixture.api('DELETE', '/api/sessions/' + encodeURIComponent('archive/main'))).status, 200)
    if ((await fixture.api('GET', '/api/sessions/main/history')).status !== 200) assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'main' })).status, 200)
    reviewMode = 'owners'
    assert.equal((await fixture.api('POST', route(SESSION) + '/review', { range: 'msg#1-2' })).status, 200)
    const rows = await until(async () => { const found = (await fixture.api('GET', '/api/proposals?status=open')).body.proposals; return found.length === 2 ? found : null }, 'notes for two owners')
    const [own, none] = owners.map(({ target }) => rows.find(row => row.targetAgent === target.agent))
    assert.equal(own.handoffSession, 'main'); assert.equal(none.handoffSession, null)
    await page.waitForSelector(`[data-proposal-row="${none.id}"]`, { visible: true })
    const hint = (agent, text) => textIn(`[data-proposal-group="${agent}"] [data-proposal-notes]`).then(found => assert(found.includes(text), found))
    await hint('main', t.text('proposals.notes.hint', { session: 'main' }))
    await hint('archive', t.text('proposals.notes.hintChoose'))
    let lookups = 0
    const count = request => { if (request.url().endsWith('/session-list/by-id')) lookups += 1 }
    page.on('request', count)
    const detail = `[data-proposal-detail="${none.id}"]`
    await openDetail(none.id)
    await new Promise(done => setTimeout(done, 800))
    assert(lookups <= 1, 'Session lookups: ' + lookups)
    assert.equal(await textIn(`${detail} [data-proposal-note-hint]`), t.text('proposals.notes.hintChoose'))
    assert.equal(await page.$eval(`${detail} [data-proposal-accept]`, node => node.disabled), true)
    await shot('12-choose-session')
    await page.type(`${detail} [data-session-selector-input]`, 'harbor/main')
    await click(`${detail} [data-session-option="harbor/main"]`)
    await page.waitForFunction(selector => !document.querySelector(selector).disabled, {}, `${detail} [data-proposal-accept]`)
    assert.equal(await textIn(`${detail} [data-proposal-note-hint]`), t.text('proposals.notes.hint', { session: 'harbor/main' }))
    await click(`${detail} [data-proposal-accept]`)
    await notice(none.id)
    assert.equal((await stored(none.id)).handoff.sessionId, 'harbor/main')
    await openDetail(own.id)
    await page.waitForFunction(selector => !document.querySelector(selector).disabled, {}, `[data-proposal-detail="${own.id}"] [data-proposal-accept]`)
    await click(`[data-proposal-detail="${own.id}"] [data-proposal-accept]`)
    await notice(own.id)
    assert.equal((await stored(own.id)).handoff.sessionId, 'main')
    page.off('request', count)
  }
  await send('shared')
  const group = '[data-proposal-group="@skills"]'
  await page.waitForSelector(`${group} [data-proposal-row]`, { visible: true })
  assert.equal(await page.$(`${group} .proposals-group-actions`), null)
  const shared = (await fixture.api('GET', '/api/proposals?status=open')).body.proposals.find(p => p.source === 'direct')
  assert.equal(shared.sourceSessionId, SESSION)
  assert.equal(shared.targetAgent, '@skills')
  await openDetail(shared.id)
  const detail = `[data-proposal-detail="${shared.id}"]`
  assert((await textIn(detail)).includes('Build before previewing.'))
  assert.equal(await page.$eval(`${detail} dl`, root => [...root.querySelectorAll('button')].some(button => button.textContent === '@skills')), false)
  await click(`${detail} [data-proposal-accept]`)
  await notice(shared.id)
  assert.equal(await readFile(join(fixture.data, 'agents', '@skills', 'preview', 'SKILL.md'), 'utf8'), shared.content)

  // A main Agent Session's ID has no Agent prefix: the review bar names the Session's Agent, and
  // "Enable and review" turns review on for that Agent and starts the review.
  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'notes' })
  assert.equal(created.status, 200)
  const notes = created.body.sessionId
  assert(!notes.includes('/'), notes)
  assert.equal((await fixture.api('POST', route(notes) + '/message', { text: 'Summarize the install page.' })).status, 202)
  await until(async () => !(await fixture.api('GET', route(notes) + '/history')).body.session.busy, 'main Session turn')
  await page.evaluate(value => window.foxwarmTest.switchToSession(value), notes)
  await page.waitForSelector(`[data-session-id="${notes}"]`, { visible: true })
  await page.click(`[data-session-id="${notes}"]`, { button: 'right' })
  await click('[data-context-menu-key="review"]')
  await page.waitForSelector('[data-session-review="warning"] [data-session-review-enable]', { visible: true })
  assert.equal(await textIn('[data-session-review="warning"] span'), t.text('proposals.review.off', { agent: 'main' }))
  await shot('09-main-review-off')
  await click('[data-session-review-enable]')
  await page.waitForSelector('[data-session-review="running"]', { visible: true, timeout: 30000 })
  assert.equal((await fixture.api('GET', '/api/proposals/agents/main')).body.review, true)
  await click('[data-session-review-cancel]')
  await page.waitForSelector('[data-session-review-result="cancelled"]', { visible: true, timeout: 30000 })
  assert.deepEqual(failures, [])
  console.log('proposals e2e passed' + (shots ? ' (screenshots: ' + suffix + ')' : ''))
} catch (error) {
  if (page && process.env.FOXWARM_E2E_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.FOXWARM_E2E_SCREENSHOT_DIR, 'proposals-failure.png') }).catch(() => {})
  await fixture.retainDiagnostics()
  console.error(failures)
  throw error
} finally {
  await fixture.cleanup()
  provider.close()
}
