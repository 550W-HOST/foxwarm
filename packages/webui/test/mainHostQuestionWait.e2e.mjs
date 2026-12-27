// A live ask_user on a real Main with a scripted Responses provider: the dock learns that the
// Session waits on the question when the wait begins, without a reload, and that it no longer
// waits once another Session's message ends the wait without answering it; an
// afterAsk:"continue" ask stays non-blocking. A pending tool approval does not hide a later wait
// on a question, nor its end. A wait that a failing sibling call cancels inside its busy tool
// batch stops showing as waited.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { appendFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'

const fixture = await createHostFixture('question-wait', {
  onPage: page => page.evaluateOnNewDocument(() => {
    if (!localStorage.getItem('foxwarm_timeline_view_v1')) localStorage.setItem('foxwarm_timeline_view_v1', 'detailed')
  }),
})
const failures = []
// The approval case holds its wait call until the page has shown the question as not waited.
let releaseWait
const waitGate = new Promise(resolve => { releaseWait = resolve })
const askedId = input => /\bq-[0-9a-f]+\b/.exec(JSON.stringify(input.find(row => row.call_id === 'ask-approval' && row.type === 'function_call_output')))?.[0]
const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const text = value => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] }]
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input
    const outputs = new Set(input.filter(row => row.type === 'function_call_output').map(row => row.call_id))
    const users = input.filter(row => row.role === 'user').map(row => JSON.stringify(row.content)).join('\n')
    const output = users.includes('SIBLING-ERROR')
      ? outputs.has('sibling-ask') ? text('SIBLING-DONE') : [call('sibling-ask', 'ask_user', { questions: [{ question: 'Keep the old index?' }] }), call('sibling-exec', 'exec', { summary: 'Rebuild the index', command: 'true' })]
      : users.includes('APPROVAL-WAIT')
      ? !outputs.has('bg-script') ? [call('bg-script', 'run_script', { summary: 'Write the report', mode: 'background', timeoutSecs: 1, code: 'return call_tool("exec", {"summary": "Write the report", "command": "true"})' })]
      : !outputs.has('ask-approval') ? [call('ask-approval', 'ask_user', { afterAsk: 'continue', questions: [{ question: 'Ship the release today?' }] })]
      : !outputs.has('wait-question') ? (await waitGate, [call('wait-question', 'wait', { reason: 'Release decision', waitQuestionIds: [askedId(input)] })])
      : text('APPROVAL-DONE')
      : users.includes('NOTIFY-APPROVAL')
      ? outputs.has('peer-notify') ? text('NOTIFY-DONE') : [call('peer-notify', 'send_to_session', { sessionId: 'question-approval', message: 'Status note from a peer.' })]
      : users.includes('PEER-SEND')
      ? outputs.has('peer-send') ? text('PEER-DONE') : [call('peer-send', 'send_to_session', { sessionId: 'question-wait', message: 'Status note from a peer.' })]
      : users.includes('ASK-CONTINUE')
      ? outputs.has('ask-continue') ? text('CONTINUE-DONE') : [call('ask-continue', 'ask_user', { afterAsk: 'continue', questions: [{ question: 'Any naming preference?' }] })]
      : outputs.has('ask-wait') ? text('WAIT-DONE') : [call('ask-wait', 'ask_user', { questions: [{ question: 'Which colour should the report use?', options: [{ label: 'Blue' }, { label: 'Green' }] }] })]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))

// What the page shows about one question: its dock state and its timeline card.
const shown = (page, question) => page.evaluate(question => {
  const dock = document.querySelector('[data-question-dock]')
  const card = [...document.querySelectorAll('[data-chat-timeline="committed"] [data-ask-user-card]')].find(item => item.textContent.includes(question))
  return {
    dock: dock && {
      expanded: dock.getAttribute('data-question-dock-expanded') === 'true',
      text: dock.innerText,
      form: !!dock.querySelector('[data-question-form]'),
    },
    card: card && { status: card.getAttribute('data-question-status'), text: card.innerText },
  }
}, question)

let failed = false
try {
  // Commands need a decision; only the approval case runs one.
  await appendFile(join(fixture.data, 'state/config.yaml'), `access:
  identities:
    reviewer: {token: synthetic-reviewer, surfaces: {webui: {sessions: [question-approval]}}}
    reader: {token: synthetic-reader, surfaces: {webui: {sessions: [question-approval]}}}
`)
  await writeFile(join(fixture.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-exec\n    action: ask\n    reason: Commands need a decision.\n    tool: {source: node, name: exec}\n    approval: {approvers: [reviewer]}\n')
  await fixture.start()
  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'question-wait' })
  assert.equal(created.status, 200)
  const sessionId = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(sessionId)
  const page = await fixture.openApp()
  await page.setViewport({ width: 1100, height: 900 })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await page.waitForSelector('[data-chat-timeline="committed"]')

  // Default afterAsk: the Session waits, and the page shows it live.
  const COLOUR = 'Which colour should the report use?'
  assert((await fixture.api('POST', route + '/message', { text: 'Pick a colour.' })).status < 300)
  await until(async () => (await fixture.api('GET', route + '/questions')).body.waitingQuestionIds?.length === 1, 'server-side wait')
  const waiting = await until(async () => {
    const seen = await shown(page, COLOUR)
    return seen.dock?.expanded && seen.dock.form && seen.card?.status === 'open' && seen.card.text.includes('Waiting for your answer') && seen
  }, 'live waiting dock', 15_000).catch(async error => { console.error(JSON.stringify(await shown(page, COLOUR))); throw error })
  // The card and the runtime line say the turn waits; the dock doesn't repeat it.
  assert.doesNotMatch(waiting.dock.text, /Waiting for your answer/)
  assert.doesNotMatch(waiting.dock.text, /keeps working/)

  // A message from another Session resumes the Session without answering the question: the wait
  // ends, the question stays open and no longer blocks.
  const peer = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'question-peer' })
  assert.equal(peer.status, 200)
  assert((await fixture.api('POST', '/api/sessions/' + encodeURIComponent(peer.body.sessionId) + '/message', { text: 'PEER-SEND' })).status < 300)
  await until(async () => {
    const history = (await fixture.api('GET', route + '/history')).body
    return !history.session?.busy && JSON.stringify(history.messages).includes('WAIT-DONE')
  }, 'resumed turn')
  assert.deepEqual((await fixture.api('GET', route + '/questions')).body.waitingQuestionIds, [])
  await until(async () => {
    const seen = await shown(page, COLOUR)
    return seen.card?.status === 'open' && !seen.card.text.includes('Waiting for your answer') && !seen.dock?.text.includes('Waiting for your answer') && seen
  }, 'live wait end', 15_000).catch(async error => { console.error(JSON.stringify(await shown(page, COLOUR))); throw error })
  assert.equal((await fixture.api('GET', route + '/questions')).body.questions[0].status, 'open')

  // afterAsk:"continue": the turn goes on and the question never blocks.
  const NAMING = 'Any naming preference?'
  assert((await fixture.api('POST', route + '/message', { text: 'ASK-CONTINUE' })).status < 300)
  await until(async () => {
    const history = (await fixture.api('GET', route + '/history')).body
    return !history.session?.busy && JSON.stringify(history.messages).includes('CONTINUE-DONE')
  }, 'continue turn')
  const open = await until(async () => {
    const seen = await shown(page, NAMING)
    return seen.card?.status === 'open' && seen.dock && seen
  }, 'continue question shown')
  assert.equal(open.dock.expanded, false)
  assert.doesNotMatch(open.dock.text, /Waiting for your answer/)
  assert.doesNotMatch(open.card.text, /Waiting for your answer/)
  assert.deepEqual((await fixture.api('GET', route + '/questions')).body.waitingQuestionIds, [])

  // A pending tool approval (a background script's command) is open while a continue ask
  // becomes waited and then stops being waited; the card follows both changes live.
  const approval = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'question-approval' })
  assert.equal(approval.status, 200)
  const approvalRoute = '/api/sessions/' + encodeURIComponent(approval.body.sessionId)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), approval.body.sessionId)
  const SHIP = 'Ship the release today?'
  assert((await fixture.api('POST', approvalRoute + '/message', { text: 'APPROVAL-WAIT' })).status < 300)
  await until(async () => {
    const view = (await fixture.api('GET', approvalRoute + '/questions')).body
    return view.approvals?.some(item => item.status === 'pending') && view.questions?.some(item => item.status === 'open') && view
  }, 'pending approval and open question')
  await until(async () => {
    const seen = await shown(page, SHIP)
    return seen.card?.status === 'open' && !seen.card.text.includes('Waiting for your answer') && seen
  }, 'non-waited question shown').catch(async error => { console.error(JSON.stringify(await shown(page, SHIP))); throw error })
  releaseWait()
  await until(async () => (await fixture.api('GET', approvalRoute + '/questions')).body.waitingQuestionIds?.length === 1, 'server-side wait beside the approval')
  await until(async () => {
    const seen = await shown(page, SHIP)
    return seen.card?.status === 'open' && seen.card.text.includes('Waiting for your answer') && seen
  }, 'live wait beside the approval', 15_000).catch(async error => { console.error(JSON.stringify(await shown(page, SHIP))); throw error })
  assert((await fixture.api('POST', '/api/sessions/' + encodeURIComponent(peer.body.sessionId) + '/message', { text: 'NOTIFY-APPROVAL' })).status < 300)
  await until(async () => {
    const history = (await fixture.api('GET', approvalRoute + '/history')).body
    return !history.session?.busy && JSON.stringify(history.messages).includes('APPROVAL-DONE')
  }, 'approval Session resumed')
  const stillPending = (await fixture.api('GET', approvalRoute + '/questions')).body
  assert.deepEqual(stillPending.waitingQuestionIds, [])
  assert(stillPending.approvals.some(item => item.status === 'pending'), 'the approval is still pending')
  await until(async () => {
    const seen = await shown(page, SHIP)
    return seen.card?.status === 'open' && !seen.card.text.includes('Waiting for your answer') && seen
  }, 'live wait end beside the approval', 15_000).catch(async error => { console.error(JSON.stringify(await shown(page, SHIP))); throw error })

  // A named identity can decide; another participant can only answer the question.
  const as = (id, path, body) => fetch(fixture.origin + approvalRoute + path, {
    method: body ? 'POST' : 'GET', headers: { authorization: `Bearer synthetic-${id}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const decision = '/approvals/' + encodeURIComponent(stillPending.approvals.find(item => item.status === 'pending').id)
  const scoped = await (await as('reviewer', '/questions')).json()
  assert.equal(scoped.approvals.find(item => item.status === 'pending').ruleOffer, undefined)
  assert.equal((await as('reviewer', decision + '/rule-offer')).status, 403)
  assert.equal((await as('reviewer', decision, { decision: 'approve', rule: { kind: 'command', scope: 'session', duration: 'hour' } })).status, 403)
  assert.equal((await as('reader', decision, { decision: 'reject' })).status, 403)
  assert.equal((await as('reviewer', decision, { decision: 'reject' })).status, 202)
  const answer = '/questions/' + stillPending.questions.find(item => item.status === 'open').id + '/answer'
  assert.equal((await as('reader', answer, { answers: [{ text: 'Tomorrow.' }] })).status, 202)
  assert.equal((await as('reviewer', answer, { answers: [{ text: 'Today.' }] })).status, 409)
  await until(async () => (await (await as('reviewer', '/history')).json()).messages.some(row =>
    row.__meta?.author?.displayName === 'reader' && !row.__meta.sender && row.parts.some(part => part.system?.includes('sender="reader"'))), 'attributed answer')

  // One batch: a waited ask and a command that needs a decision. While the command waits, the
  // Session is busy and the ask's wait is declared; rejecting the command fails the batch, which
  // cancels the wait before the Session is idle again.
  const sibling = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'question-sibling' })
  assert.equal(sibling.status, 200)
  const siblingRoute = '/api/sessions/' + encodeURIComponent(sibling.body.sessionId)
  const KEEP = 'Keep the old index?'
  assert((await fixture.api('POST', siblingRoute + '/message', { text: 'SIBLING-ERROR' })).status < 300)
  const declared = await until(async () => {
    const view = (await fixture.api('GET', siblingRoute + '/questions')).body
    return view.waitingQuestionIds?.length === 1 && view.approvals?.find(item => item.status === 'pending')
  }, 'wait declared inside the busy batch')
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sibling.body.sessionId)
  await until(async () => {
    const seen = await shown(page, KEEP)
    return seen.card?.status === 'open' && seen.card.text.includes('Waiting for your answer') && seen
  }, 'waiting shown during the batch', 15_000).catch(async error => { console.error(JSON.stringify(await shown(page, KEEP))); throw error })
  assert((await fixture.api('POST', siblingRoute + '/approvals/' + encodeURIComponent(declared.id), { decision: 'reject' })).status < 300)
  await until(async () => {
    const history = (await fixture.api('GET', siblingRoute + '/history')).body
    return !history.session?.busy && JSON.stringify(history.messages).includes('SIBLING-DONE')
  }, 'batch failed and turn ended')
  const cancelled = (await fixture.api('GET', siblingRoute + '/questions')).body
  assert.deepEqual(cancelled.waitingQuestionIds, [])
  assert.equal(cancelled.questions.find(item => item.questions[0].question === KEEP).status, 'open')
  await until(async () => {
    const seen = await shown(page, KEEP)
    return seen.card?.status === 'open' && !seen.card.text.includes('Waiting for your answer') && !seen.dock?.text.includes('Waiting for your answer') && seen
  }, 'cancelled wait shown live', 15_000).catch(async error => { console.error(JSON.stringify(await shown(page, KEEP))); throw error })

  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'A waited ask opens the dock live; a peer message ends the wait live; afterAsk continue stays non-blocking; a pending approval does not hide a question wait or its end; a wait cancelled by a failing sibling call stops showing as waited.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  await new Promise(done => model.close(done))
}
