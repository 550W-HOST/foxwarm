// Quoting against a real Main, in Conversation: selected text of a persisted message goes out as
// `<quote msg="N">` inside the user's own text, is stored unchanged, shows as a quote after a
// reload and leads back to message N; the turn scrollbar previews the reply, not the quote.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const fixture = await createHostFixture('message-quote', {})
const errors = []
try {
  // Configured models keep the App out of first-run Setup; turns fail fast against a closed port.
  await writeFile(fixture.modelPath, JSON.stringify({
    default: 'local/wire', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } },
  }))
  await fixture.start()
  const { body: { sessionId } } = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'quoting' })
  const history = async () => (await fixture.api('GET', `/api/sessions/${encodeURIComponent(sessionId)}/history`)).body.messages || []
  const text = row => row.parts.map(part => part.text || part.system || '').join('')

  const page = await fixture.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1280, height: 860 })
  await page.evaluate(id => { window.location.hash = `#session/${encodeURIComponent(id)}` }, sessionId)
  const editor = '.foxwarm-chat-composer-textarea'
  await page.waitForSelector(editor, { visible: true })
  const send = async () => {
    await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
  }
  await page.click(editor)
  await page.keyboard.type('Rotate the staging keys on Friday')
  await send()
  const original = await until(async () => (await history()).find(row => text(row).includes('Rotate the staging keys')), 'first message')
  const source = `[data-chat-timeline="committed"] [data-quote-source="${original.__meta.seq}"]`
  await page.waitForSelector(source)

  const box = await page.$eval(source, row => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const start = walker.currentNode.data.indexOf('staging keys')
      if (start < 0) continue
      const range = document.createRange()
      range.setStart(walker.currentNode, start)
      range.setEnd(walker.currentNode, start + 'staging keys'.length)
      return range.getBoundingClientRect().toJSON()
    }
  })
  await page.mouse.move(box.left + 1, box.top + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.right - 1, box.top + box.height / 2, { steps: 5 })
  await page.mouse.up()
  await page.waitForFunction(() => document.querySelector('[data-selection-action-bar]')?.style.visibility === 'visible')
  await page.click('[data-selection-action="quote"]')
  await page.waitForSelector('[data-composer-quote-id]')
  await page.keyboard.type('Make it Monday')
  await send()
  const wire = `<quote msg="${original.__meta.seq}">staging keys</quote>Make it Monday`
  await until(async () => (await history()).some(row => text(row).includes(wire)), 'stored quote')

  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  const jump = `[data-message-quote-block="${original.__meta.seq}"] [data-message-quote-open]`
  await page.waitForSelector(jump, { visible: true })
  await page.click(jump)
  await page.waitForSelector(`${source}.fw-exec-link-flash`)

  const turns = await fixture.api('GET', `/api/sessions/${encodeURIComponent(sessionId)}/history/turns`)
  assert.deepEqual(turns.body.turns.map(turn => turn.preview), ['Rotate the staging keys on Friday', 'Make it Monday'])
  assert.deepEqual(errors, [])
} finally {
  await fixture.cleanup()
}
