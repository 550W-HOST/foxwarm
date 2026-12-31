// Open in Viewer from Code's tab menu shows the file in the WebUI's viewer, where a comment
// can be written and sent to a chosen Session. Code opens a folder of the test's own. Needs the Code workbench installed.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { codeChromeArgs, createHostFixture, until } from './mainHostFixture.mjs'

const received = []
const model = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk
  received.push(raw)
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }], usage: { input_tokens: 5, output_tokens: 3 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
const fixture = await createHostFixture('code-open-in-viewer', { chromeArgs: codeChromeArgs })
const frameSelector = 'iframe[data-foxwarm-vscode-web-frame]'
let page
// Asked anew each time: a wait begun while the workbench's document is replaced can miss the new one.
const inCode = async read => (await (await page.$(frameSelector))?.contentFrame())?.evaluateHandle(read).catch(() => undefined)
try {
  const project = join(fixture.root, 'project')
  await mkdir(project)
  await writeFile(join(project, 'plan.md'), '# Plan\n\nThe release goes out on Friday.\n')
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['wire'] } } }))
  await fixture.start()
  const id = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'plan' })).body.sessionId
  await fixture.api('POST', `/api/sessions/${encodeURIComponent(id)}/name`, { name: 'Plan the release' })
  // Code opens the Session's directory; without one it is the whole file system.
  assert.equal((await fixture.api('POST', `/api/sessions/${encodeURIComponent(id)}/cwd`, { cwd: project })).status, 200)
  page = await fixture.openApp()
  await page.setViewport({ width: 1280, height: 860 })
  page.on('dialog', dialog => void dialog.accept().catch(() => {}))
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForSelector('[data-session-header-node]')
  await page.click('[data-session-header-node]')
  await page.waitForSelector('[data-context-menu-key="code"]:not(:disabled)')
  await page.click('[data-context-menu-key="code"]')
  const entry = () => until(async () => (await inCode(() => [...document.querySelectorAll('.explorer-folders-view .monaco-list-row')].find(row => row.textContent.trim() === 'plan.md')))?.asElement(), 'plan.md in the Explorer', 60000)
  const menuItem = () => inCode(() => {
    const roots = [document, ...[...document.querySelectorAll('.shadow-root-host')].map(host => host.shadowRoot)]
    return roots.flatMap(root => [...root.querySelectorAll('.action-menu-item')]).find(item => item.textContent.includes('Open in Viewer'))
  }).then(handle => handle?.asElement())
  // The row can be drawn again while the tree loads, the command comes with its extension, and Code
  // ignores a press right after a menu opens. Each step is repeated until it shows its effect.
  await entry()
  await until(async () => {
    if (await page.$('[data-file-viewer]')) return true
    const item = await menuItem()
    if (item) await item.click().catch(() => {})
    else {
      await page.keyboard.press('Escape')
      await (await entry()).click({ button: 'right' }).catch(() => {})
    }
    return page.waitForSelector('[data-file-viewer]', { timeout: item ? 3000 : 500 }).catch(() => null)
  }, 'Open in Viewer', 60000)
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
  assert.match(received.at(-1), /<quote file=\\"[^"]*\/project\/plan\.md\\" node=\\"master\\" lines=\\"3\\">[^]*<\/quote>\\nThursday\./)
  console.log('Open in Viewer browser test passed.')
} catch (error) {
  const directory = process.env.FOXWARM_E2E_SCREENSHOT_DIR
  if (page && directory) {
    await page.screenshot({ path: join(directory, 'code-open-in-viewer-failure.png'), captureBeyondViewport: false }).catch(() => {})
    const code = await (await inCode(() => ({
      title: document.title,
      explorer: [...document.querySelectorAll('.explorer-folders-view .monaco-list-row')].map(row => row.textContent.trim()),
      text: document.body?.innerText.slice(0, 4000),
    })))?.jsonValue().catch(() => null)
    await writeFile(join(directory, 'code-open-in-viewer-failure.json'), JSON.stringify(code ?? null, null, 2)).catch(() => {})
  }
  await fixture.retainDiagnostics?.()
  throw error
} finally {
  await fixture.cleanup()
  model.close()
}
