// The Chat composer against a real Main: with two Chats side by side, each pane's + attaches to its
// own Session; after a reload the attachment asks to be reattached, and reattaching the same file
// (same name, type and size) lets the message send. FOXWARM_SCREENSHOT_DIR=<dir> also saves
// screenshots. All data is fictional.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const fixture = await createHostFixture('composer', {})
const STATE_KEY = 'foxwarm_workbench_state_v4'
const errors = []
try {
  // Configured models keep the App out of first-run Setup; turns fail fast against a closed port.
  await writeFile(fixture.modelPath, JSON.stringify({
    default: 'local/wire', defaultEffort: 'low', defaultChildModel: 'worker', defaultChildEffort: 'none',
    providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] }, worker: 'local/wire' },
  }))
  await fixture.start()
  const session = async name => {
    const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: name })
    assert.equal(created.status, 200)
    return created.body.sessionId
  }
  const [left, right] = [await session('left-notes'), await session('right-notes')]
  const note = join(fixture.root, 'note.txt')
  await writeFile(note, 'Release checklist\n')

  const page = await fixture.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1440, height: 900 })
  const chat = id => `[data-workbench-content-tab="chat:${id}"]`
  const pane = (id, tabId) => ({ id, kind: 'pane', tabIds: [tabId], activeTabId: tabId, collapsed: false })
  const tabs = Object.fromEntries([left, right].map(id => [`chat:${id}`, { id: `chat:${id}`, type: 'chat', sessionId: id, title: id }]))
  await page.evaluate((key, state, route) => {
    localStorage.setItem(key, JSON.stringify({ state, version: 1 }))
    history.replaceState(null, '', '#tab/' + encodeURIComponent(route))
  }, STATE_KEY, {
    version: 4, tabsById: tabs, focusedPaneId: 'left', recentPaneIds: ['left'],
    root: { id: 'root', kind: 'split', direction: 'row', sizes: [50, 50], children: [pane('left', `chat:${left}`), pane('right', `chat:${right}`)] },
  }, `chat:${left}`)
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  for (const id of [left, right]) await page.waitForSelector(`${chat(id)} [aria-label="Attach files"]`, { visible: true })

  // The right pane's + attaches to the right pane's Session.
  const attach = async (selector, path) => {
    const [chooser] = await Promise.all([page.waitForFileChooser(), page.click(selector)])
    await chooser.accept([path])
  }
  await attach(`${chat(right)} [aria-label="Attach files"]`, note)
  await page.waitForSelector(`:is(${chat(left)}, ${chat(right)}) [data-composer-attachment-ref]`)
  assert.equal(await page.$(`${chat(left)} [data-composer-attachment-ref]`), null, 'the left pane got the right pane\'s file')
  assert.ok(await page.$(`${chat(right)} [data-composer-attachment-ref]`))

  // After a reload the file itself is gone: reattaching the same file makes the message sendable.
  await page.click(`${chat(right)} .cm-content`)
  await page.keyboard.type('Checklist attached')
  await page.waitForFunction(() => Object.keys(localStorage).some(key => localStorage.getItem(key)?.includes('Checklist attached')))
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await page.waitForSelector(`${chat(right)} [data-composer-attachment-ref][data-attachment-missing="true"]`)
  await page.click(`${chat(right)} [data-composer-attachment-ref] [data-composer-block-open]`)
  await page.waitForSelector('[role="dialog"][aria-label="Attachment information"]')
  await attach('[role="dialog"][aria-label="Attachment information"] [data-composer-reattach]', note)
  await page.waitForSelector(`${chat(right)} [data-composer-attachment-ref][data-attachment-missing="false"]`)
  const sent = page.waitForRequest(request => request.method() === 'POST' && request.url().includes(encodeURIComponent(right)) && request.url().includes('/message'), { timeout: 10000 })
  await page.click(`${chat(right)} .cm-content`)
  await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
  await sent
  assert.equal(await page.$eval(chat(right), root => root.textContent.includes('must be reattached or removed before sending')), false)
  await until(async () => (await fixture.api('GET', `/api/sessions/${encodeURIComponent(right)}/history`)).body.messages?.some(row => JSON.stringify(row).includes('Checklist attached')), 'sent message')

  // A file dropped on the left Chat, on the editor, on the composer's edge, on the messages or on the header,
  // adds exactly one attachment to the left draft and none to the right one.
  const attachments = id => page.$$eval(`${chat(id)} [data-composer-attachment-ref]`, chips => chips.length)
  const rightBefore = await attachments(right)
  for (const [index, place] of ['editor', 'edge', 'messages', 'header'].entries()) {
    await page.evaluate((root, place, name) => {
      const scope = document.querySelector(root)
      const box = (place === 'editor' ? scope.querySelector('.cm-content')
        : place === 'edge' ? scope.querySelector('.foxwarm-chat-composer-inner')
        : place === 'header' ? scope.querySelector('[data-content-header-title]')
        : scope.querySelector('.foxwarm-chat-message-region')).getBoundingClientRect()
      const [x, y] = place === 'edge' ? [box.left + 2, box.top + 2] : [box.left + box.width / 2, box.top + box.height / 2]
      const target = document.elementFromPoint(x, y)
      const files = new DataTransfer()
      files.items.add(new File([place], `${name}.txt`, { type: 'text/plain' }))
      for (const type of ['dragenter', 'dragover', 'drop']) {
        target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: files }))
      }
    }, chat(left), place, `dropped-${place}`)
    await until(async () => await attachments(left) === index + 1, `one attachment from a drop on the ${place}`, 5000)
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(await attachments(left), index + 1, `a drop on the ${place} added one attachment`)
    assert.equal(await attachments(right), rightBefore, `a drop on the left ${place} left the right draft alone`)
  }

  // Over the header the composer shows its drop hint; over the Session panel it doesn't, and a
  // drop there attaches nothing.
  const dragOver = (selector, types) => page.$eval(`${chat(left)} ${selector}`, (target, types) => {
    const files = new DataTransfer()
    files.items.add(new File(['panel'], 'panel.txt', { type: 'text/plain' }))
    for (const type of types) target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: files }))
    return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(!!target.closest('.foxwarm-chat-root').querySelector('[data-composer-drop-hint]')))))
  }, types)
  const dropped = await attachments(left)
  assert.equal(await dragOver('[data-content-header-title]', ['dragover']), true)
  await page.waitForFunction(() => !document.querySelector('[data-composer-drop-hint]'))
  await page.click(`${chat(left)} [data-session-panel-toggle]`)
  await page.waitForSelector(`${chat(left)} [data-session-panel-body]`)
  assert.equal(await dragOver('[data-session-panel-body]', ['dragover']), false)
  await dragOver('[data-session-panel-body]', ['dragover', 'drop'])
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(await attachments(left), dropped)
  await page.click(`${chat(left)} [data-session-panel-toggle]`)

  // The model popup is as tall as its short list, names the effort slider, and the child column
  // keeps the name of the button that opened it.
  await page.click(`${chat(left)} .foxwarm-model-selector-trigger`)
  const popup = '[data-model-selector-popup="true"]'
  await page.waitForSelector(`${popup} [data-model-option-row]`, { visible: true })
  await page.waitForFunction(selector => document.querySelector(selector).getBoundingClientRect().height < 380, {}, popup)
  assert.equal(await page.$eval(`${popup} [data-model-effort-title]`, element => element.textContent), 'Reasoning effort')
  if (shots) await page.screenshot({ path: join(shots, 'model-popup.png') })
  await page.click(`${popup} [data-model-child-mode="specific"]`)
  await page.waitForSelector(`${popup} [data-model-column="child"]`)
  assert.equal(await page.$eval(`${popup} [data-model-column="child"]`, element => element.getAttribute('aria-label')), 'Child defaults')
  const child = `${popup} [data-model-column="child"]`
  const automatic = `${child} [data-model-option-key="__default__"]`
  assert.equal(await page.$eval(automatic, el => el.textContent), 'Use global defaultworker')
  assert.equal(await page.$eval(`${popup} [data-model-column="current"] input[type="range"]`, el => el.value), '1')
  assert.equal(await page.$eval(`${child} input[type="range"]`, el => el.value), '0')
  await page.click(`${child} [data-model-option-key="local/wire"]`)
  await page.waitForSelector(`${child} [data-model-option-key="local/wire"][aria-pressed="true"]:enabled`)
  await page.click(automatic)
  await page.waitForSelector(`${automatic}[aria-pressed="true"]:enabled`)
  const saved = (await fixture.api('GET', `/api/sessions/${encodeURIComponent(left)}/state`)).body.session
  assert.equal(saved.childModelDefault, null)
  assert.equal(saved.effectiveChildModelKey, 'worker')
  assert.equal(saved.effectiveChildEffort, 'none')
  if (shots) await page.screenshot({ path: join(shots, 'model-popup-children.png') })
  await page.keyboard.press('Escape')

  // A file dropped where nothing takes it doesn't replace the WebUI with that file.
  const stray = await page.evaluate(() => {
    const files = new DataTransfer()
    files.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' }))
    const target = document.querySelector('[data-workbench-tab-strip], [role="tablist"]') || document.body
    return ['dragover', 'drop'].map(type => {
      const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: files })
      target.dispatchEvent(event)
      return event.defaultPrevented
    })
  })
  assert.deepEqual(stray, [true, true])

  assert.deepEqual(errors, [])
  if (shots) await mkdir(shots, { recursive: true })
  console.log('composer e2e passed')
} catch (error) {
  await fixture.retainDiagnostics()
  throw error
} finally {
  await fixture.cleanup()
}
