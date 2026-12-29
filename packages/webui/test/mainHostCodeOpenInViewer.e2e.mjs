// Open in Viewer from Code's tab menu shows the file in the WebUI's viewer, where a comment
// can be written and sent to a chosen Session. The file is this repository's own. Needs the Code workbench installed.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { codeChromeArgs, createHostFixture, until, sleep } from './mainHostFixture.mjs'

const received = []
const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  received.push(raw)
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }], usage: { input_tokens: 5, output_tokens: 3 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
const fixture = await createHostFixture('code-open-in-viewer', { chromeArgs: codeChromeArgs })
let page
try {
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
  await fixture.start()
  const id = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'plan' })).body.sessionId
  await fixture.api('POST', `/api/sessions/${encodeURIComponent(id)}/name`, { name: 'Plan the release' })
  page = await fixture.openApp()
  await page.setViewport({ width: 1280, height: 860 })
  page.on('dialog', dialog => void dialog.accept().catch(() => {}))
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForSelector('[data-session-header-node]')
  await page.click('[data-session-header-node]')
  await page.waitForSelector('[data-context-menu-key="code"]:not(:disabled)')
  await page.click('[data-context-menu-key="code"]')
  const frameSelector = 'iframe[data-foxwarm-vscode-web-frame]'
  await page.waitForSelector(frameSelector)
  const frame = await (await page.$(frameSelector)).contentFrame()
  await frame.waitForSelector('.monaco-workbench .explorer-folders-view', { timeout: 60000 })
  await sleep(2000)
  await frame.click('.monaco-workbench .explorer-folders-view')
  const row = async label => {
    const handle = await frame.waitForFunction(label => [...document.querySelectorAll('.explorer-folders-view .monaco-list-row')].find(row => row.textContent.trim() === label), { timeout: 30000 }, label)
    await handle.asElement().click()
    return handle.asElement()
  }
  if (!await frame.evaluate(() => [...document.querySelectorAll('.explorer-folders-view .monaco-list-row')].some(row => row.textContent.trim() === 'architecture.md'))) await row('docs')
  const entry = await row('architecture.md')
  await sleep(1000)
  await entry.click({ button: 'right' })
  const item = await frame.waitForFunction(() => {
    const roots = [document, ...[...document.querySelectorAll('.shadow-root-host')].map(host => host.shadowRoot)]
    return roots.flatMap(root => [...root.querySelectorAll('.action-menu-item')]).find(item => item.textContent.includes('Open in Viewer'))
  }, { timeout: 15000 })
  // Code ignores a press right after a menu opens.
  await sleep(700)
  await item.asElement().click()
  await page.waitForSelector('[data-file-viewer] [data-note-write]', { timeout: 20000 })
  await page.waitForSelector('[data-file-viewer-rendered] p')
  await page.click('[data-file-viewer] [data-note-write]')
  await page.click('[data-file-viewer-rendered] p')
  await page.waitForSelector('[data-note-comment]')
  await page.type('[data-note-comment]', 'Thursday.')
  await page.click('[data-note-save]')
  // Opened from no Session, so one is chosen first.
  await page.waitForSelector('[data-notes-bar] [data-session-selector-input]')
  assert.equal(await page.$eval('[data-notes-send]', button => button.disabled), true)
  await page.type('[data-notes-bar] [data-session-selector-input]', 'Plan the')
  await page.waitForSelector(`[data-session-option="${id}"]`)
  await page.click(`[data-session-option="${id}"]`)
  await page.click('[data-notes-send]')
  await until(() => received.length > 0, 'the note', 20000)
  assert.match(received.at(-1), /<quote file=\\"[^"]*docs\/architecture\.md\\" node=\\"master\\" lines=\\"\d+(?:-\d+)?\\">[^]*<\/quote>\\nThursday\./)
  console.log('Open in Viewer browser test passed.')
} catch (error) {
  if (process.env.FOXWARM_SCREENSHOT_DIR) await page?.screenshot({ path: join(process.env.FOXWARM_SCREENSHOT_DIR, 'code-open-in-viewer-failure.png') }).catch(() => {})
  await fixture.retainDiagnostics?.()
  throw error
} finally {
  await fixture.cleanup()
  model.close()
}
