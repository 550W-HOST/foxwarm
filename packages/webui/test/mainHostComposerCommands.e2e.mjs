// The Chat composer's slash commands, its Stop beside Send, the running-command count, and
// Simple mode's New topic, against an owned Main with a scripted model.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const route = id => '/api/sessions/' + encodeURIComponent(id)
const composer = id => `[data-chat-session-id="${id}"] [contenteditable="true"]`
const composerText = (page, id) => page.$eval(composer(id), node => node.textContent)
const clearComposer = async page => { await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control'); await page.keyboard.press('Backspace') }

// An OpenAI Responses endpoint: BG starts a background command, HOLD answers only when released
// (or never, when the request is aborted by Stop), anything else gets a short answer.
function scriptedModel() {
  const held = []
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    const input = JSON.stringify(body.input)
    const reply = output => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 10, output_tokens: 2 } } }) + '\n\n')
    }
    const text = value => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] }]
    const last = body.input.at(-1)
    if (last?.type === 'function_call_output') return reply(text('BG-STARTED'))
    if (input.includes('RUN-BG') && !input.includes('BG-STARTED'))
      return reply([{ type: 'function_call', call_id: 'bg', name: 'exec', arguments: JSON.stringify({ command: 'sleep 60', summary: 'Wait a minute', timeout: 1 }) }])
    if (JSON.stringify(last).includes('HOLD')) { held.push(() => reply(text('HELD-DONE'))); return }
    reply(text('OK'))
  })
  return {
    async start() { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}` },
    release() { for (const done of held.splice(0)) done() },
    async stop() { server.closeAllConnections(); await new Promise(done => server.close(done)) },
  }
}

async function startHost(name) {
  const model = scriptedModel()
  const baseUrl = await model.start()
  const host = await createHostFixture(name)
  try {
    await host.start()
    await host.save({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl, models: ['wire'] } } })
    await host.api('POST', '/api/webui/settings', { mode: 'full' })
  } catch (error) {
    await host.cleanup()
    await model.stop()
    throw error
  }
  return { host, model }
}

async function openChat(page, id) {
  await page.evaluate(target => window.foxwarmTest.switchToSession(target), id)
  await page.waitForSelector(composer(id))
}

test('Enter runs a whole slash command and applies a suggestion otherwise; /session new opens the new Session', async () => {
  const { host, model } = await startHost('composer-commands')
  try {
    const page = await host.openApp()
    page.setDefaultTimeout(20_000)
    await page.setViewport({ width: 1280, height: 800 })
    await openChat(page, 'main')
    await page.click(composer('main'))
    const overlay = '[data-chat-session-id="main"] [data-slash-command-overlay]'
    const keys = () => page.$eval(`${overlay} [data-slash-command-keys]`, node => node.dataset.slashCommandKeys)
    const keysAre = value => page.waitForFunction((selector, value) => document.querySelector(selector)?.dataset.slashCommandKeys === value, {}, `${overlay} [data-slash-command-keys]`, value)
    const highlighted = () => page.evaluate(selector => document.querySelector(selector)?.textContent ?? null, `${overlay} [data-active="true"] span`)
    const highlightIs = value => page.waitForFunction((selector, value) => document.querySelector(selector)?.textContent === value, {}, `${overlay} [data-active="true"] span`, value)

    // A noun alone still needs a verb: Enter applies the completion.
    await page.keyboard.type('/session')
    await page.waitForSelector(overlay)
    assert.equal(await keys(), 'apply')
    await page.keyboard.press('Enter')
    await until(async () => await composerText(page, 'main') === '/session ', 'Enter applies /session')

    // A whole command: Enter runs it.
    await page.keyboard.type('list')
    await page.waitForFunction(selector => document.querySelector(selector)?.dataset.slashCommandKeys === 'run', {}, `${overlay} [data-slash-command-keys]`)
    await page.keyboard.press('Enter')
    await until(async () => await composerText(page, 'main') === '', 'Enter runs /session list')
    // Until the send is answered, Enter leaves the next one in the composer.
    await page.waitForSelector('[data-chat-session-id="main"] form[aria-busy="true"]', { hidden: true })
    await page.waitForFunction(() => document.querySelector('[data-chat-session-id="main"] [data-chat-timeline="committed"]')?.textContent.includes('main'))

    // A suggestion chosen with the arrow keys is applied by Enter, and Tab always applies.
    await page.keyboard.type('/session list')
    await page.waitForSelector(overlay)
    await page.keyboard.press('ArrowDown')
    assert.equal(await keys(), 'apply')
    await page.keyboard.press('Enter')
    await until(async () => await composerText(page, 'main') === '/session list ', 'Enter applies the chosen suggestion')
    // The choice belonged to that edit: the same command typed again runs.
    await clearComposer(page)
    // A choice that is never applied is dropped too once the text changes, even back to the same text.
    await page.keyboard.type('/session list')
    await keysAre('run')
    await page.keyboard.press('ArrowDown')
    await keysAre('apply')
    await page.keyboard.press('Backspace')
    await page.keyboard.type('t')
    await keysAre('run')
    await page.keyboard.press('ArrowDown')
    await keysAre('apply')
    await clearComposer(page)
    await page.keyboard.type('/session list')
    await keysAre('run')
    await page.keyboard.press('Enter')
    await until(async () => await composerText(page, 'main') === '', 'the retyped command runs')

    // In the catalog's order clear-parent comes before clear, and compact-threshold before
    // compact: the highlight follows the word typed, so Enter runs what is highlighted.
    await page.keyboard.type('/session clear')
    await highlightIs('clear')
    await keysAre('run')
    await page.keyboard.press('ArrowDown')
    await keysAre('apply')
    assert.notEqual(await highlighted(), 'clear')
    await clearComposer(page)
    await page.keyboard.type('/session compact')
    await highlightIs('compact')
    await keysAre('run')
    await clearComposer(page)
    // An unfinished option value is not a whole command.
    await page.keyboard.type('/session list --scope c')
    await keysAre('apply')
    await clearComposer(page)
    // Shift+Enter never runs: here it starts a new line, as without the menu.
    await page.keyboard.type('/session rename Trip')
    await page.keyboard.down('Shift'); await page.keyboard.press('Enter'); await page.keyboard.up('Shift')
    await sleep(300)
    assert.match(await page.$eval(composer('main'), node => node.innerText), /^\/session rename Trip\n/)
    await clearComposer(page)
    await page.keyboard.type('/session stat')
    // Apply and select all in the same frame. A deferred caret move would undo the selection.
    const selected = await page.evaluate(async () => {
      const editor = document.activeElement
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }))
      await new Promise(resolve => requestAnimationFrame(resolve))
      return getSelection().toString()
    })
    assert.equal(selected, '/session status ', 'Tab applies and preserves the next selection')
    await page.keyboard.press('Backspace')

    // A required argument is still missing: Enter applies, as before.
    await page.keyboard.type('/session rename')
    await page.waitForSelector(overlay)
    assert.equal(await keys(), 'apply')
    await clearComposer(page)

    // /session new opens the Session it created.
    await page.keyboard.type('/session new')
    await page.keyboard.press('Enter')
    const opened = await until(() => page.evaluate(() => {
      const id = decodeURIComponent(location.hash.replace(/^#tab\//, '')).replace(/^chat:/, '')
      return id && id !== 'main' && document.querySelector(`[data-chat-session-id="${CSS.escape(id)}"]`) ? id : null
    }), '/session new opens the new Session')
    const sessions = (await host.api('GET', '/api/sessions')).body.sessions.map(row => row.id)
    assert.ok(sessions.includes(opened), JSON.stringify({ opened, sessions }))
  } catch (error) {
    await host.retainDiagnostics()
    throw error
  } finally {
    await host.cleanup()
    await model.stop()
  }
})

test('the running-command count arrives with the timeline, and Stop stays beside Send while a draft is written', async () => {
  const { host, model } = await startHost('composer-running')
  try {
    const created = await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'bg' })
    const id = created.body.sessionId
    assert.equal((await host.api('POST', route(id) + '/message', { text: 'RUN-BG' })).status, 202)
    await until(async () => {
      const history = (await host.api('GET', route(id) + '/history')).body
      return !history.session.busy && JSON.stringify(history.messages).includes('BG-STARTED')
    }, 'the background command started and the turn finished')
    const history = (await host.api('GET', route(id) + '/history')).body
    assert.equal(history.session.runningExecs, 1, 'the history response carries the count')

    const page = await host.openApp()
    page.setDefaultTimeout(30_000)
    await page.setViewport({ width: 1280, height: 800 })
    // A slow connection: the count must not trail the timeline or vanish when history lands.
    const cdp = await page.createCDPSession()
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 600, downloadThroughput: 256 * 1024, uploadThroughput: 256 * 1024 })
    await page.evaluate(target => window.foxwarmTest.switchToSession(target), id)
    const root = `[data-chat-session-id="${id}"]`
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent.includes('BG-STARTED'), { polling: 20 }, `${root} [data-chat-timeline="committed"]`)
    const visible = () => page.$(`${root} [data-running-commands-control]`)
    await until(visible, 'the count shows with the timeline', 1500)
    await sleep(4000)
    assert.ok(await visible(), 'the count stays after every load settles')
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })

    // While a reply runs, a draft puts Send in the send position and keeps a small Stop beside it.
    assert.equal((await host.api('POST', route(id) + '/message', { text: 'HOLD' })).status, 202)
    await page.waitForSelector(`${root} [data-composer-action="stop"]`)
    assert.equal(await page.$(`${root} [data-composer-side-stop]`), null, 'an empty draft keeps Stop in the send position')
    await page.click(composer(id))
    await page.keyboard.type('a follow-up draft')
    await page.waitForSelector(`${root} [data-composer-action="send"]`)
    await page.waitForSelector(`${root} [data-composer-side-stop]`)
    await page.click(`${root} [data-composer-side-stop]`)
    await until(async () => !(await host.api('GET', route(id) + '/history')).body.session.busy, 'Stop ends the reply')
    assert.equal(await composerText(page, id), 'a follow-up draft', 'the draft stays')
    await page.waitForFunction(selector => !document.querySelector(selector), {}, `${root} [data-composer-side-stop]`)
    assert.ok(await visible(), 'Stop ended the wait, not the background command')
  } catch (error) {
    await host.retainDiagnostics()
    throw error
  } finally {
    model.release()
    await host.cleanup()
    await model.stop()
  }
})

test('New topic in Simple mode does not reuse another empty Session that holds a draft', async () => {
  const { host, model } = await startHost('simple-new-topic-draft')
  try {
    const created = await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'drafty' })
    const drafty = created.body.sessionId
    const page = await host.openApp()
    page.setDefaultTimeout(20_000)
    await page.setViewport({ width: 1280, height: 800 })
    // In full mode the user starts writing in an empty Session and leaves it.
    await openChat(page, drafty)
    await page.click(composer(drafty))
    await page.keyboard.type('half-written thought')
    await until(() => page.evaluate(key => localStorage.getItem(key), 'composer_draft_v1_' + drafty), 'the draft is saved')

    await host.api('POST', '/api/webui/settings', { mode: 'simple' })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await waitForWebUiReady(page)
    const current = () => page.evaluate(() => document.querySelector('[data-simple-app] .foxwarm-chat-root')?.dataset.chatSessionId ?? null)
    const first = await until(current, 'Simple mode opens a topic')
    assert.notEqual(first, drafty, 'the first topic is not the Session holding the draft')
    await page.click('[data-simple-new-topic]')
    // The button is disabled until the topic is open, which may mean creating it first.
    await page.waitForSelector('[data-simple-new-topic]:not([disabled])')
    const next = await until(current, 'New topic opens a topic')
    assert.notEqual(next, drafty)
    assert.equal(await page.$eval('[data-simple-app] [contenteditable="true"]', node => node.textContent), '', 'no foreign draft in the new topic')
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).segments[0].text, 'composer_draft_v1_' + drafty), 'half-written thought', 'the draft stays with its Session')

    // /session new opens the new Session as the topic.
    const sent = []
    page.on('request', request => { if (request.url().endsWith('/message')) sent.push(['sent', request.url().split('/api/')[1], request.postData()]) })
    page.on('response', async response => { if (response.url().endsWith('/message')) sent.push(['answered', response.status(), await response.text().catch(() => '')]) })
    await page.click('[data-simple-app] [contenteditable="true"]')
    await page.keyboard.type('/session new')
    await page.keyboard.press('Enter')
    const newTopic = await until(async () => { const id = await current(); return id && id !== next ? id : null }, '/session new opens a new topic').catch(async error => {
      console.error('/session new: ' + JSON.stringify({ next, sent, page: await page.evaluate(() => ({
        topic: document.querySelector('[data-simple-app] .foxwarm-chat-root')?.dataset.chatSessionId,
        composer: document.querySelector('[data-simple-app] [contenteditable="true"]')?.textContent,
        focus: document.activeElement?.outerHTML.slice(0, 160),
        menu: document.querySelector('[data-slash-command-overlay]')?.textContent.slice(0, 200) ?? null,
      })) }))
      throw error
    })
    assert.notEqual(newTopic, drafty)
    await page.waitForFunction(id => document.activeElement?.isContentEditable && document.activeElement.closest(`[data-chat-session-id="${id}"]`), {}, newTopic)
    assert.ok((await host.api('GET', '/api/sessions')).body.sessions.some(row => row.id === newTopic && !row.parentSessionId))

    // A Session of another Agent is no topic: the topic stays and the reply names the Session.
    assert.equal((await host.api('POST', '/api/agents', { agentId: 'second' })).status, 201)
    await page.click('[data-simple-app] [contenteditable="true"]')
    await page.keyboard.type('/session create second outside')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => /Created session \S*outside/.test(document.querySelector('[data-simple-app] .foxwarm-chat-root')?.textContent ?? ''))
    await sleep(500)
    assert.equal(await current(), newTopic, 'the topic stays')
    assert.equal(await page.$('[data-child-view]'), null)

    // /fork --attach makes a child of the topic: it opens in the read-only child view and the
    // topic stays.
    await page.click('[data-simple-app] [contenteditable="true"]')
    await page.keyboard.type('/fork --attach')
    await page.keyboard.press('Enter')
    const childId = await until(() => page.evaluate(() => document.querySelector('[data-child-view] [data-chat-session-id]')?.getAttribute('data-chat-session-id') ?? null), 'the fork opens in the child view')
    assert.equal(await current(), newTopic)
    assert.equal((await host.api('GET', '/api/sessions')).body.sessions.find(row => row.id === childId)?.parentSessionId, newTopic)
  } catch (error) {
    await host.retainDiagnostics()
    throw error
  } finally {
    await host.cleanup()
    await model.stop()
  }
})
