// The dock brings a question's timeline card into view on a real Main with a scripted Responses
// provider. Expanding the dock on a question, switching to one with its tabs, or moving on to one
// after answering puts the card's top at the top of the visible timeline, or leaves the timeline
// alone when the card is fully visible; a card outside the mounted rows (active history) or the
// loaded Archive pages (Conversation) is reached first. The card shows its context in full,
// without a scroll of its own, and the dock shows none for the Session's own asks.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, requiredCompactOperations, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

// Optional evidence directory for screenshots.
const shots = process.env.QUESTION_REVEAL_SCREENSHOTS
const theme = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
const fixture = await createHostFixture('question-reveal', {
  onPage: page => page.evaluateOnNewDocument(light => {
    if (!localStorage.getItem('foxwarm_timeline_view_v1')) localStorage.setItem('foxwarm_timeline_view_v1', 'detailed')
    if (!localStorage.getItem('foxwarm_theme_selection_v3')) localStorage.setItem('foxwarm_theme_selection_v3', light)
  }, theme('light')),
})

const FIRST = 'First: which layout should the report use?'
const SECOND = 'Second: which region hosts the job?'
const THIRD = 'Third: proceed with the rollout?'
const FOURTH = 'Fourth: keep the old index?'
const FIFTH = 'Fifth: archive the logs?'
const SIXTH = 'Sixth: rotate the keys?'
const longContext = title => [
  `## ${title}`,
  '',
  'The report job reads **12 tables**; the runs so far:',
  '',
  ...Array.from({ length: 40 }, (_, index) => `- Run ${index + 1}: finished in ${40 + index} s`),
].join('\n')
// Enough rows after the first ask that active history doesn't mount it and Conversation's first
// Archive page doesn't load it.
const FILL = 60
const failures = []
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const message = value => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] })
const ask = (id, question, context, afterAsk = 'continue') => call(id, 'ask_user', { afterAsk, ...(context ? { context } : {}), questions: [{ question, options: [{ label: 'Yes' }, { label: 'No' }] }] })
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input
    if (JSON.stringify(input).includes('COMPACTION STARTED:')) {
      const prompt = input.filter(row => row.role === 'user').flatMap(row => row.content || []).map(part => part.text || '').join('\n')
      const output = [call('compact-plan', 'submit_compact_plan', { replaceAsBlocks: requiredCompactOperations(prompt, 'Earlier work on the report.') })]
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
      return
    }
    const outputs = new Set(input.filter(row => row.type === 'function_call_output').map(row => row.call_id))
    const last = JSON.stringify(input.filter(row => row.role === 'user').at(-1)?.content ?? '')
    const step = (id, output) => outputs.has(id) ? [message(id + ' done')] : [output]
    let output
    if (last.includes('ASK-1')) output = step('ask-1', ask('ask-1', FIRST, longContext('First plan')))
    // A thinking model's asking message after a tool call of the same turn: reasoning and text
    // before the call, the reasoning counted in the earlier tool group.
    else if (last.includes('ASK-2')) output = !outputs.has('pre-2') ? [message('Looking up the regions.'), call('pre-2', 'read', { filePath: 'regions.txt' })] : outputs.has('ask-2') ? [message('ask-2 done')] : [{ type: 'reasoning', id: 'rs-ask-2', summary: [{ type: 'summary_text', text: 'Weighing the regions.' }] }, message('Before choosing, one question.'), ask('ask-2', SECOND, longContext('Second plan'))]
    else if (last.includes('ASK-3')) output = step('ask-3', ask('ask-3', THIRD))
    else if (last.includes('ASK-4')) output = step('ask-4', ask('ask-4', FOURTH, 'Waited question.', 'wait'))
    else if (last.includes('ASK-5')) output = step('ask-5', ask('ask-5', FIFTH, 'Short waited question.', 'wait'))
    // An ask made through `ctl tool call`.
    else if (last.includes('ASK-6')) output = step('ask-6', call('ask-6', 'ctl', { command: 'tool call builtin:ask_user --args @args', values: { args: { afterAsk: 'continue', questions: [{ question: SIXTH, options: [{ label: 'Yes' }, { label: 'No' }] }] } } }))
    else if (/PING-\d+/.test(last)) output = [message(last.match(/PING-\d+/)[0].replace('PING', 'PONG'))]
    else if (last.includes('FILL')) {
      const done = [...outputs].filter(id => id.startsWith('fill-')).length
      output = done < FILL ? [message(`Checking part ${done + 1}.`), call('fill-' + done, 'read', { filePath: `missing-${done}.txt` })] : [message('FILL-DONE')]
    } else output = [message('ANSWER-SEEN')]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'], contextLimit: 100000, asyncCompact: false } } }))

// Where a question's card is in the timeline's visible area, and what the dock shows.
const geometry = (page, question) => page.evaluate(question => {
  const container = document.querySelector('.foxwarm-chat-messages')
  const view = container.getBoundingClientRect()
  const inset = Math.max(8, parseFloat(getComputedStyle(container).scrollPaddingTop) || 0)
  const card = [...container.querySelectorAll('[data-chat-timeline="committed"] [data-ask-user-card]')].find(item => item.textContent.includes(question))
  const rect = card?.getBoundingClientRect()
  const context = card?.querySelector('[data-question-context]')
  const dock = document.querySelector('[data-question-dock]')
  const header = document.querySelector('[data-mobile-chat-ui] [data-mobile-chat-header]')
  // The composer, dock included, overlays the bottom of the timeline.
  const composer = document.querySelector('.foxwarm-chat-composer')
  const visibleBottom = Math.min(container.clientHeight, composer.getBoundingClientRect().top + parseFloat(getComputedStyle(composer).paddingTop) - view.top)
  return {
    scrollTop: container.scrollTop,
    atBottom: container.scrollHeight - container.scrollTop - container.clientHeight < 2,
    card: rect && { top: rect.top - view.top, bottom: rect.bottom - view.top, height: rect.height },
    clientHeight: container.clientHeight,
    visibleBottom,
    inset,
    // The card's context reads in the flow: nothing in or around it scrolls.
    context: context && { scrolls: context.scrollHeight > context.clientHeight + 1 || ['auto', 'scroll'].includes(getComputedStyle(context).overflowY) || ['auto', 'scroll'].includes(getComputedStyle(card).overflowY), height: context.clientHeight },
    dock: dock && { expanded: dock.getAttribute('data-question-dock-expanded') === 'true', context: !!dock.querySelector('[data-question-context]'), selected: dock.querySelector('[role="tab"][aria-selected="true"]')?.textContent || '', top: dock.getBoundingClientRect().top },
    headerBottom: header ? header.getBoundingClientRect().bottom : null,
    viewTop: view.top,
  }
}, question)

// The card's top at the top of the visible timeline.
async function revealed(page, question, label) {
  const seen = await until(async () => {
    const value = await geometry(page, question)
    return value.card && Math.abs(value.card.top - value.inset) <= 3 && value
  }, label, 15_000).catch(async error => { console.error(label, JSON.stringify(await geometry(page, question))); throw error })
  return seen
}

const tab = (page, question) => page.evaluate(question => [...document.querySelectorAll('[data-question-dock] [role="tab"]')].find(item => item.textContent.includes(question.slice(0, 12)))?.click(), question)
const toggle = page => page.click('[data-question-dock] > button[aria-expanded]')
const toBottom = page => page.evaluate(() => { const container = document.querySelector('.foxwarm-chat-messages'); container.scrollTop = container.scrollHeight })

async function shot(page, name) {
  if (!shots) return
  await page.mouse.move(0, 0)
  await sleep(200)
  await page.screenshot({ path: join(shots, name + '.png') })
}

async function open(page, sessionId, view, mode) {
  await page.evaluate((view, selection) => { localStorage.setItem('foxwarm_timeline_view_v1', view); localStorage.setItem('foxwarm_theme_selection_v3', selection) }, view, theme(mode))
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await page.waitForSelector('[data-question-dock]')
}

let failed = false
try {
  if (shots) await mkdir(shots, { recursive: true })
  await fixture.start()
  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'question-reveal' })
  assert.equal(created.status, 200)
  const sessionId = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(sessionId)
  const turn = async (text, done) => {
    assert((await fixture.api('POST', route + '/message', { text })).status < 300)
    await until(async () => {
      const history = (await fixture.api('GET', route + '/history')).body
      return !history.session?.busy && JSON.stringify(history.messages).includes(done)
    }, text + ' turn', 60_000)
  }
  await turn('ASK-1', 'ask-1 done')
  await turn('FILL', 'FILL-DONE')
  await turn('ASK-2', 'ask-2 done')
  await turn('ASK-3', 'ask-3 done')
  const view = (await fixture.api('GET', route + '/questions')).body
  assert.equal(view.questions.length, 3)
  assert(view.questions.every(record => Number.isSafeInteger(record.callSeq)), 'records name their asking message')

  const page = await fixture.openApp()
  await page.setViewport({ width: 1100, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await open(page, sessionId, 'detailed', 'light')
  await until(async () => (await geometry(page, THIRD)).card, 'latest card')
  await toBottom(page)
  let seen = await geometry(page, FIRST)
  assert.equal(seen.card, undefined, 'the first ask is outside the mounted rows')
  seen = await until(async () => { const value = await geometry(page, FIRST); return value.dock && value }, 'dock shown')
  assert.equal(seen.dock.expanded, false, JSON.stringify(seen))

  // Expanding the dock on the first question mounts and reveals its card; the dock shows no
  // context for it.
  await toggle(page)
  seen = await revealed(page, FIRST, 'expand reveals an unmounted card')
  assert.equal(seen.dock.context, false, 'no dock context for an own ask')
  assert.equal(seen.context.scrolls, false, 'the card context does not scroll')
  assert(seen.card.height > seen.visibleBottom, 'the long card is taller than the visible timeline')
  await shot(page, 'dock-reveal-desktop-light')

  // A tab switch reveals the second card.
  await tab(page, SECOND)
  seen = await revealed(page, SECOND, 'tab reveals')
  assert.equal(seen.dock.context, false)
  assert.equal(seen.context.scrolls, false)

  // A fully visible card doesn't move.
  await toBottom(page)
  await sleep(200)
  const before = await geometry(page, THIRD)
  assert(before.card.top >= before.inset && before.card.bottom <= before.visibleBottom, 'third card fully visible ' + JSON.stringify(before))
  await tab(page, THIRD)
  await sleep(400)
  const after = await geometry(page, THIRD)
  assert.equal(after.dock.selected.includes('Third'), true)
  assert(Math.abs(after.scrollTop - before.scrollTop) < 1, `a visible card stays put ${before.scrollTop} -> ${after.scrollTop}`)

  // Answering moves the dock on to the first question, which is revealed; the reply that follows
  // leaves the timeline where the reveal put it.
  await page.click('[data-question-dock] [data-question-option="Yes"]')
  await page.evaluate(() => [...document.querySelectorAll('[data-question-dock] button')].find(button => button.textContent === 'Submit')?.click())
  seen = await revealed(page, FIRST, 'after-submit advance reveals')
  await until(async () => (await page.evaluate(() => document.querySelector('[data-chat-timeline="committed"]').textContent.includes('ANSWER-SEEN'))), 'reply shown', 20_000)
  await sleep(300)
  const settled = await geometry(page, FIRST)
  assert(Math.abs(settled.scrollTop - seen.scrollTop) < 1, `a later message does not move a revealed card ${seen.scrollTop} -> ${settled.scrollTop}`)

  // Skipping a waited question from the dock, with other questions open: the dock stays open
  // (it was expanded only because the Session waited) and moves on to the first, revealed.
  assert((await fixture.api('POST', route + '/message', { text: 'ASK-4' })).status < 300)
  await until(async () => { const value = await geometry(page, FOURTH); return value.dock?.expanded && value.dock.selected.includes('Fourth') && value.card }, 'waited ask shown', 20_000)
  // A fresh page: the dock is expanded only because the Session waits.
  await open(page, sessionId, 'detailed', 'light')
  await until(async () => { const value = await geometry(page, FOURTH); return value.dock?.expanded && value.dock.selected.includes('Fourth') && value.card }, 'waited ask after reload', 20_000)
  await toBottom(page)
  await sleep(300)
  const skip = () => page.evaluate(() => [...document.querySelectorAll('[data-question-dock] button')].find(button => button.textContent === 'Skip')?.click())
  await skip()
  seen = await revealed(page, FIRST, 'after-skip advance reveals')
  assert.equal(seen.dock.expanded, true, 'the dock stays open after the skip')
  assert(seen.dock.selected.includes('First'))

  // Expanding the dock by hand at the bottom on a short last question: the dock grows the
  // timeline's bottom space, the card stays visible above it and the reader keeps following.
  assert((await fixture.api('POST', route + '/message', { text: 'ASK-5' })).status < 300)
  await until(async () => { const value = await geometry(page, FIFTH); return value.dock?.expanded && value.dock.selected.includes('Fifth') && value.card }, 'second waited ask shown', 20_000)
  await toggle(page)
  await until(async () => !(await geometry(page, FIFTH)).dock.expanded, 'dock collapsed')
  await toBottom(page)
  await sleep(300)
  await toggle(page)
  await sleep(600)
  const bottom = await geometry(page, FIFTH)
  assert.equal(bottom.dock.expanded, true)
  assert(bottom.dock.selected.includes('Fifth'))
  assert.equal(bottom.atBottom, true, 'still at the bottom ' + JSON.stringify(bottom))
  assert(bottom.card.top >= bottom.inset && bottom.card.bottom <= bottom.visibleBottom, 'the short last card stays visible above the dock ' + JSON.stringify(bottom))
  await skip()
  await revealed(page, FIRST, 'after the second skip')

  // Mobile: the dock shrinks the timeline and a header overlays it; the card top lands below it.
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await page.waitForSelector('[data-mobile-chat-ui]')
  seen = await until(async () => { const value = await geometry(page, FIRST); return value.dock && value }, 'mobile dock', 15_000)
  if (seen.dock.expanded) await toggle(page)
  await toBottom(page)
  await sleep(300)
  await toggle(page)
  seen = await revealed(page, FIRST, 'mobile expand reveals')
  assert(seen.inset > 8, 'mobile inset clears the header ' + seen.inset)
  if (seen.headerBottom !== null) assert(seen.viewTop + seen.card.top >= seen.headerBottom, 'card top below the header')
  assert(seen.viewTop + seen.card.top < seen.dock.top, 'card top above the dock')
  await shot(page, 'dock-reveal-mobile-light')

  // Grouped: the card's collapsed tool group is opened for the reveal.
  await page.setViewport({ width: 1100, height: 900 })
  await open(page, sessionId, 'grouped', 'light')
  await until(async () => (await geometry(page, FIRST)).dock, 'grouped dock')
  await toBottom(page)
  if ((await geometry(page, FIRST)).dock.expanded) await toggle(page)
  await sleep(300)
  assert.equal((await geometry(page, SECOND)).card, undefined, 'the second card is folded in Grouped')
  await toggle(page)
  seen = await revealed(page, FIRST, 'grouped expand reveals')
  // The second ask's message leads with reasoning and text: its own call's group opens.
  await tab(page, SECOND)
  seen = await revealed(page, SECOND, 'grouped tab reveals a folded card')
  assert.equal(seen.dock.context, false)
  const groupOf = question => page.evaluate(question => {
    const card = [...document.querySelectorAll('[data-chat-timeline="committed"] [data-ask-user-card]')].find(item => item.textContent.includes(question))
    return card?.closest('[data-tool-group]')?.getAttribute('data-tool-group') ?? null
  }, question)
  const secondGroup = await groupOf(SECOND)
  assert(secondGroup, 'the card is in its tool group')
  const pong = async n => {
    assert((await fixture.api('POST', route + '/message', { text: `PING-${n}` })).status < 300)
    await until(() => page.evaluate(text => document.querySelector('[data-chat-timeline="committed"]').textContent.includes(text), `PONG-${n}`), `PONG-${n}`, 20_000)
    await sleep(300)
  }

  // The revealed group collapses by hand and stays collapsed.
  await page.evaluate(key => document.querySelector(`[data-tool-group="${CSS.escape(key)}"] button[aria-label="Collapse tool group"]`).click(), secondGroup)
  await until(async () => !(await geometry(page, SECOND)).card, 'group collapsed by hand')
  await pong(1)
  assert.equal((await geometry(page, SECOND)).card, undefined, 'a collapsed group stays collapsed')

  // With the search box holding a match, a reveal still opens and places the card, and a later
  // message doesn't move the timeline.
  await page.click('button[aria-label="Find in chat"]')
  await page.waitForSelector('[data-chat-search] input')
  await page.type('[data-chat-search] input', 'Checking part 30')
  await sleep(800)
  await tab(page, SECOND)
  seen = await revealed(page, SECOND, 'reveal with search open')
  await pong(2)
  let still = await geometry(page, SECOND)
  assert(Math.abs(still.scrollTop - seen.scrollTop) < 1, `no late jump with search open ${seen.scrollTop} -> ${still.scrollTop}`)
  await page.keyboard.press('Escape')
  await sleep(500)
  const closed = await geometry(page, SECOND)
  await pong(3)
  still = await geometry(page, SECOND)
  assert(Math.abs(still.scrollTop - closed.scrollTop) < 1, `no late jump after search closes ${closed.scrollTop} -> ${still.scrollTop}`)

  // An ask made through `ctl tool call` is revealed from its own call too.
  assert((await fixture.api('POST', route + '/message', { text: 'ASK-6' })).status < 300)
  await until(async () => (await page.evaluate(() => [...document.querySelectorAll('[data-question-dock] [role="tab"]')].some(item => item.textContent.includes('Sixth')))), 'ctl ask in the dock', 20_000)
  await pong(4)
  await toBottom(page)
  await sleep(300)
  assert.equal((await geometry(page, SIXTH)).card, undefined, 'the ctl ask is folded in Grouped')
  await tab(page, SIXTH)
  // Its group opens; the card, near the bottom, lands fully visible or at the top.
  await until(async () => {
    const value = await geometry(page, SIXTH)
    return value.card && value.card.top >= value.inset - 3 && value.card.bottom <= value.visibleBottom + 1 && value
  }, 'grouped reveals a ctl ask', 15_000).catch(async error => { console.error(JSON.stringify(await geometry(page, SIXTH))); throw error })

  // After compaction, Detailed no longer holds the first ask's message: the dock shows its
  // context itself.
  assert((await fixture.api('POST', route + '/message', { text: '/compact' })).status < 300)
  const firstSeq = view.questions.find(record => record.questions[0].question === FIRST).callSeq
  await until(async () => {
    const history = (await fixture.api('GET', route + '/history')).body
    return !history.session?.busy && history.messages.some(row => row.__meta?.contextBlock) && !history.messages.some(row => row.__meta?.seq === firstSeq)
  }, 'first ask compacted', 30_000)
  await open(page, sessionId, 'detailed', 'light')
  if (!(await geometry(page, FIRST)).dock.expanded) await toggle(page)
  await until(async () => (await geometry(page, FIRST)).dock.selected.includes('First'), 'first selected')
  seen = await geometry(page, FIRST)
  assert.equal(seen.card, undefined)
  assert.equal(seen.dock.context, true, 'the dock shows the context of an unreachable card')

  // Conversation (continuous history): the first ask is outside the loaded Archive pages.
  await open(page, sessionId, 'conversation', 'dark')
  await until(async () => (await geometry(page, SECOND)).dock, 'conversation dock')
  await toBottom(page)
  if ((await geometry(page, FIRST)).dock.expanded) await toggle(page)
  await sleep(300)
  assert.equal((await geometry(page, FIRST)).card, undefined, 'first ask not loaded in Conversation')
  const pages = []
  page.on('request', request => { if (request.url().includes('/history/continuous')) pages.push(request.url()) })
  await toggle(page)
  seen = await revealed(page, FIRST, 'conversation reveals an unloaded card')
  assert(pages.some(url => url.includes(`beforeSeq=${firstSeq + 1}`)), 'Archive pages loaded around the ask ' + JSON.stringify(pages))
  assert.equal(seen.context.scrolls, false)
  await shot(page, 'dock-reveal-conversation-dark')

  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'The dock reveals a question card on expand, tab switch and after-submit or skip advance, unmounted, folded in Grouped (also behind reasoning, with search open, collapsible by hand) or unloaded, desktop and mobile; a visible card stays, also at the bottom; the card context does not scroll and the dock shows it only for an unreachable card.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  await new Promise(done => model.close(done))
}
