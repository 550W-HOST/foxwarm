// A Code tab that isn't visible never takes the keyboard, against a real Main with the Code
// workbench installed. The workbench focuses itself when it finishes loading; started visible
// it keeps that focus, started and then hidden it must not get it. The test holds the
// workbench's main module across each reload so that the hidden load is the one that happens.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { codeChromeArgs, createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const fixture = await createHostFixture('code-focus', { chromeArgs: codeChromeArgs })
const failures = []
const example = resolve('skills/react-artifacts/examples/sorting.json')
// The first turn publishes an interactive artifact; a HOLD-TURN turn never answers, so it
// can be stopped.
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    if (raw.includes('HOLD-TURN')) return
    const output = raw.includes('function_call_output')
      ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The example is ready.' }] }]
      : [{ type: 'function_call', call_id: 'publish', name: 'ctl', arguments: JSON.stringify({ command: 'artifact publish @file', values: { file: example } }) }]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 5, output_tokens: 3 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
let failed = false
try {
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
  await fixture.start()
  const session = async name => {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: name })
    assert.equal(created.status, 200)
    return created.body.sessionId
  }
  const sessionId = await session('code-focus'), otherId = await session('code-focus-b')
  const route = '/api/sessions/' + encodeURIComponent(sessionId)
  assert((await fixture.api('POST', route + '/message', { text: 'Create the example.' })).status < 300)
  await until(async () => {
    const history = (await fixture.api('GET', route + '/history')).body
    return !history.session?.busy && JSON.stringify(history.messages).includes('The example is ready.')
  }, 'artifact turn', 60000)

  const page = await fixture.openApp()
  await page.setViewport({ width: 1200, height: 860 })
  // A reload can meet the workbench's own leave confirmation; the test reloads on purpose.
  page.on('dialog', dialog => { console.error(JSON.stringify({ dialog: dialog.type(), message: dialog.message().slice(0, 200) })); void dialog.accept().catch(() => {}) })
  await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  // Code opens from the Node chip's menu in the Chat header.
  const openCode = async () => {
    await page.click('[data-session-header-node]')
    await page.waitForSelector('[data-context-menu-key="code"]:not(:disabled)')
    await page.click('[data-context-menu-key="code"]')
  }
  await page.waitForSelector('[data-session-header-node]')

  const chatTab = id => `[data-tab-id="chat:${id}"]`
  const codeTab = '[data-tab-id="vscode-web:master"]'
  const composer = '.foxwarm-chat-composer-textarea'
  const codeFrame = 'iframe[data-foxwarm-vscode-web-frame]'
  const workbench = selector => page.evaluate((frame, selector) => !!document.querySelector(frame)?.contentDocument?.querySelector(selector), codeFrame, selector)
  const activeInCode = () => page.evaluate(frame => document.activeElement === document.querySelector(frame), codeFrame)
  const codeHidden = hidden => page.waitForFunction((frame, hidden) => document.querySelector(frame)?.closest('[data-workbench-content-tab]')?.inert === hidden, {}, codeFrame, hidden)
  // Loaded, with the Welcome editor it opens (and focuses) on a fresh workspace.
  const workbenchSettled = async () => {
    await until(() => workbench('.monaco-workbench .gettingStartedContainer'), 'Code workbench and its Welcome editor', 60000)
    await sleep(1500)
  }

  // A workbench that starts visible takes focus, as before.
  await openCode()
  await until(activeInCode, 'focus in the visible Code workbench', 60000)
  // Reloading while the workbench is still starting can stall the navigation.
  await workbenchSettled()

  // The workbench's main module waits while a reload is being set up. Only that request is
  // paused; everything else, cache included, behaves as usual.
  const cdp = await page.createCDPSession()
  let holding = false
  const held = []
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*workbench.web.main.internal.js*', requestStage: 'Request' }] })
  cdp.on('Fetch.requestPaused', ({ requestId }) => {
    if (holding) held.push(requestId)
    else cdp.send('Fetch.continueRequest', { requestId }).catch(() => {})
  })
  const release = () => {
    holding = false
    for (const requestId of held.splice(0)) cdp.send('Fetch.continueRequest', { requestId }).catch(() => {})
  }
  // Reload with Code as the active tab of its pane (its frame starts), then show the Chat tab
  // in its place before the workbench loads.
  const reloadIntoHiddenCode = async () => {
    holding = true
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }); await waitForWebUiReady(page)
    await page.waitForSelector(codeFrame)
    await until(() => held.length > 0, 'the held workbench module', 30000)
    await page.click(chatTab(sessionId))
    await codeHidden(true)
  }

  // Typing in the composer goes on landing there.
  await page.click(codeTab)
  await reloadIntoHiddenCode()
  await page.click(composer)
  await page.keyboard.type('hello')
  release()
  await workbenchSettled()
  assert.equal(await activeInCode(), false, 'the hidden workbench does not take focus')
  assert.equal(await page.evaluate(selector => !!document.activeElement?.closest(selector), composer), true, 'focus stays in the composer')
  await page.keyboard.type(' world')
  assert.equal(await page.$eval(composer, element => element.textContent), 'hello world')
  await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control'); await page.keyboard.press('Backspace')

  // An anchored menu opened before the workbench loads stays open.
  await page.click(codeTab)
  await reloadIntoHiddenCode()
  await page.click('[aria-label="Open session options"]')
  await page.waitForSelector('[data-session-ui-settings-menu]')
  release()
  await workbenchSettled()
  assert.ok(await page.$('[data-session-ui-settings-menu]'), 'the menu stays open')
  assert.equal(await activeInCode(), false)
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-session-ui-settings-menu]'))

  // An interactive artifact being used keeps the keyboard: focus moving from its frame into
  // Code would give the top window no second blur.
  await page.click(codeTab)
  await reloadIntoHiddenCode()
  await page.waitForSelector('.artifact-run-placeholder', { timeout: 30000 })
  await page.$eval('.artifact-run-placeholder', element => element.scrollIntoView({ block: 'center' }))
  await page.click('.artifact-run-placeholder')
  await page.waitForSelector('iframe.artifact-sandbox[data-ready="true"]', { timeout: 30000 })
  const artifact = await until(() => page.frames().find(frame => frame.url().startsWith('blob:')), 'the artifact document', 20000)
  await artifact.waitForSelector('button')
  await artifact.click('button')
  assert.equal(await page.evaluate(() => document.activeElement?.matches('iframe.artifact-sandbox')), true)
  release()
  await workbenchSettled()
  assert.equal(await activeInCode(), false)
  assert.equal(await page.evaluate(() => document.activeElement?.matches('iframe.artifact-sandbox')), true, 'the artifact keeps focus')

  // Stop leaves focus on a button that turns disabled (Send); the workbench still gets none.
  await page.click(codeTab)
  await reloadIntoHiddenCode()
  assert((await fixture.api('POST', route + '/message', { text: 'HOLD-TURN' })).status < 300)
  const stop = '[data-composer-action="stop"]'
  await page.waitForSelector(stop, { timeout: 30000 })
  await page.click(stop)
  await page.waitForFunction(() => { const button = document.querySelector('.foxwarm-composer-send-button'); return button?.dataset.composerAction === 'send' && button.disabled }, { timeout: 30000 })
  release()
  await workbenchSettled()
  assert.equal(await activeInCode(), false, 'Stop: the hidden workbench does not take focus')

  // Split Chats: the user clicks one composer, then the other Chat's message area (focus falls
  // to the page). The workbench loading behind the first Chat moves neither focus nor route.
  await page.click(codeTab)
  await page.evaluate((sessionId, otherId) => {
    const key = 'foxwarm_workbench_state_v4'
    const stored = JSON.parse(localStorage.getItem(key))
    const state = stored.state
    const chat = state.tabsById[`chat:${sessionId}`]
    state.tabsById[`chat:${otherId}`] = { ...chat, id: `chat:${otherId}`, sessionId: otherId, title: otherId }
    state.root = { id: 'focus-split', kind: 'split', direction: 'row', sizes: [1, 1], children: [
      { id: 'focus-left', kind: 'pane', tabIds: [`chat:${sessionId}`, 'vscode-web:master'], activeTabId: 'vscode-web:master' },
      { id: 'focus-right', kind: 'pane', tabIds: [`chat:${otherId}`], activeTabId: `chat:${otherId}` },
    ] }
    state.focusedPaneId = 'focus-left'
    state.recentPaneIds = ['focus-left', 'focus-right']
    localStorage.setItem(key, JSON.stringify(stored))
  }, sessionId, otherId)
  await reloadIntoHiddenCode()
  const content = id => `[data-workbench-content-tab="chat:${id}"]`
  await page.click(`${content(sessionId)} ${composer}`)
  const blank = await page.$eval(`${content(otherId)} .foxwarm-chat-messages`, element => { const rect = element.getBoundingClientRect(); return { x: rect.left + 12, y: rect.top + 12 } })
  await page.mouse.click(blank.x, blank.y)
  await page.waitForFunction(id => location.hash === '#tab/' + encodeURIComponent(`chat:${id}`), {}, otherId)
  release()
  await workbenchSettled()
  assert.equal(await activeInCode(), false)
  assert.equal(await page.evaluate(() => location.hash), '#tab/' + encodeURIComponent(`chat:${otherId}`), 'the route stays on the clicked Chat')
  assert.equal(await page.evaluate(selector => !!document.activeElement?.closest(selector), composer), false, 'no composer took focus')
  await page.keyboard.type('x')
  assert.deepEqual(await page.$$eval(composer, elements => elements.map(element => element.textContent)), ['', ''], 'no draft received the keys')

  // Shown again, Code takes a click into its editor area as before.
  await page.click(codeTab)
  await codeHidden(false)
  const box = await (await page.$(codeFrame)).boundingBox()
  await page.mouse.click(box.x + box.width * 0.6, box.y + box.height * 0.5)
  await until(activeInCode, 'focus in the shown Code workbench', 10000)

  // A closed Code tab leaves nothing behind: its window is collected (the bootstrap's observer
  // on this document is gone with it).
  await page.evaluate(frame => { window.closedCodeWindow = new WeakRef(document.querySelector(frame).contentWindow) }, codeFrame)
  await page.click(`${codeTab} button[aria-label="Close tab"]`)
  await page.waitForFunction(frame => !document.querySelector(frame), {}, codeFrame)
  await until(async () => {
    await cdp.send('HeapProfiler.collectGarbage')
    return page.evaluate(() => !window.closedCodeWindow.deref())
  }, 'the closed Code window collected', 30000)
  assert.deepEqual(failures, [])
  console.log(JSON.stringify({ result: 'A hidden Code workbench that finishes loading takes no focus from a composer, a menu, an artifact, a stopped turn or split Chats; a visible one takes focus.' }))
} catch (error) {
  failed = true
  console.error('Main output:\n' + (fixture.output ?? ''))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
