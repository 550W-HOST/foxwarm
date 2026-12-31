// Unsent notes at the edges: another login in the same browser, another tab acting while a file is
// read again, two tabs on different versions, a comment still being written, and a document that
// changed, went away or can't be read.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { functionCall, responsesHistory } from './ctlModelCalls.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const GUIDE = '# Guide\n\n| Case | Now |\n| --- | --- |\n| Upgrade | 4.5 days refunded |\n\nStop the timer.\n\nStart the timer.\n'
const received = []
let calls = 0
const model = createServer(async (request, response) => {
  let raw = ''
  for await (const chunk of request) raw += chunk
  const text = JSON.stringify(responsesHistory(JSON.parse(raw)).at(-1))
  received.push(text)
  const output = text.includes('WRITE-DOCS') ? [
    functionCall('w1', 'write', { filePath: 'docs/guide.md', content: GUIDE, createDirs: true }),
    functionCall('w2', 'write', { filePath: 'docs/list.txt', content: Array.from({ length: 600 }, (_, index) => `item ${index + 1}`).join('\n') }),
    functionCall('w3', 'ctl', { command: 'session brief docs/brief.md', summary: 'Bind the brief' }),
    functionCall('w4', 'write', { filePath: 'docs/brief.md', content: '## Next\n\n- Announce on Friday\n' }),
  ] : text.includes('WRITE-AGAIN') ? [functionCall('again', 'write', { filePath: 'docs/guide.md', content: GUIDE, overwrite: true })]
    : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Done ${++calls}.` }] }]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'r' + received.length, output, usage: { input_tokens: 10, output_tokens: 4 } } }) + '\n\n')
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')

const fixture = await createHostFixture('document-notes-safety')
let page
try {
  await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:${model.address().port}\n    apiKey: synthetic\n    models: [wire]\n`)
  await appendFile(join(fixture.data, 'state/config.yaml'), 'access:\n  identities:\n    reader: {token: synthetic-reader, surfaces: {webui: {sessions: [release, website, upload]}}}\n')
  await fixture.start()
  const create = async (sessionId, name) => {
    const id = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId })).body.sessionId
    await fixture.api('POST', `/api/sessions/${encodeURIComponent(id)}/name`, { name })
    return id
  }
  const id = await create('release', 'Release')
  const other = await create('website', 'Website')
  const third = await create('upload', 'Upload')
  await fixture.api('POST', `/api/sessions/${id}/message`, { text: 'WRITE-DOCS' })
  await until(async () => { const { session } = (await fixture.api('GET', `/api/sessions/${id}/state`)).body; return !session.busy && session.messageCount >= 4 }, 'the documents')
  const guide = join(fixture.data, 'agents/main/docs/guide.md')

  page = await fixture.openApp()
  const tab = async (hash = id) => {
    const next = await page.browserContext().newPage()
    await next.setViewport({ width: 1280, height: 860 })
    await next.goto(`${fixture.origin}/#${encodeURIComponent(hash)}`, { waitUntil: 'load' })
    await waitForWebUiReady(next)
    await next.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${hash}"]`)
    return next
  }
  await page.setViewport({ width: 1280, height: 860 })
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${id}"]`)

  const open = async (target, name = 'guide.md') => {
    await target.bringToFront()
    await target.waitForSelector('[data-turn-files-toggle]')
    await sleep(700)
    if (!await target.$('[data-turn-file]')) { await target.click('[data-turn-files-toggle]'); await sleep(500) }
    await target.click(`[data-turn-file$="${name}"] button`)
    await target.waitForSelector(name.endsWith('.md') ? '[data-file-viewer-rendered] p' : '[data-file-viewer] .cm-line')
    await sleep(200)
  }
  const close = async target => { await target.bringToFront(); await target.click('[data-file-viewer] button:has(svg.lucide-x)'); await target.waitForFunction(() => !document.querySelector('[data-file-viewer]')) }
  const start = async (target, words, comment) => {
    await target.click('[data-file-viewer] [data-note-write]')
    const block = await target.evaluateHandle(words => [...document.querySelectorAll('[data-file-viewer-rendered] :is(p, td)')].find(node => node.textContent === words), words)
    await block.click()
    await target.waitForSelector('[data-note-comment]')
    await target.type('[data-note-comment]', comment)
  }
  const add = async (target, words, comment) => {
    await start(target, words, comment)
    await target.click('[data-note-save]')
    await target.waitForFunction(() => !document.querySelector('[data-note-comment]'))
  }
  const composerText = target => target.$eval('[data-composer-notes-toggle]', node => node.textContent).catch(() => '')
  const sendFromComposer = async (target, text = '') => {
    await target.bringToFront()
    const before = received.length
    await target.click('.foxwarm-chat-composer [contenteditable="true"]')
    if (text) await target.keyboard.type(text)
    await target.keyboard.down('Control'); await target.keyboard.press('Enter'); await target.keyboard.up('Control')
    await until(() => received.length > before, 'the composer message')
    return received.at(-1)
  }
  const sendFromViewer = async target => {
    const before = received.length
    await target.bringToFront()
    await target.click('[data-notes-send]')
    await until(() => received.length > before, 'the viewer message')
    await target.waitForFunction(() => !document.querySelector('[data-file-viewer]'))
    return received.at(-1)
  }
  const stored = (target, session = id) => target.evaluate(session => Object.entries(localStorage).filter(([key]) => key.startsWith('foxwarm_doc_notes_v1:') && key.endsWith(`:instance:${session}`)).flatMap(([, value]) => JSON.parse(value)), session)

  // 1. Another login in the same browser sees, sends and changes only its own notes.
  await open(page)
  await add(page, 'Stop the timer.', 'ADMIN-NOTE')
  await close(page)
  assert.equal(await composerText(page), '1 comment')
  const login = token => page.browserContext().setCookie({ name: 'foxwarm_token', value: token, url: fixture.origin, path: '/' })
  const adminToken = await page.evaluate(() => localStorage.getItem('foxwarm_token'))
  await login('synthetic-reader')
  await page.evaluate(() => localStorage.removeItem('foxwarm_token'))
  await page.reload({ waitUntil: 'load' })
  await waitForWebUiReady(page)
  await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${id}"] .foxwarm-chat-composer [contenteditable="true"]`)
  assert.equal((await page.evaluate(async () => (await (await fetch('/api/auth/session')).json()).role)), 'webui')
  await sleep(500)
  assert.equal(await composerText(page), '')
  assert.ok(!(await sendFromComposer(page, 'Only my words.')).includes('ADMIN-NOTE'))
  await (await page.waitForSelector('[data-guest-brief]', { visible: true })).click()
  // It may write to this Session, so it may comment on the brief it can read.
  await page.waitForSelector('[data-note-write]', { visible: true })
  await sleep(500)
  await page.click('[data-note-write]')
  await (await page.evaluateHandle(() => [...document.querySelectorAll('[data-quote-source="document"] li')].at(-1))).click()
  await page.type('[data-note-comment]', 'READER-NOTE')
  await page.click('[data-note-save]')
  await page.waitForSelector('[data-notes-bar]')
  await login(fixture.token)
  await page.evaluate(token => { if (token) localStorage.setItem('foxwarm_token', token) }, adminToken)
  await page.goto(`${fixture.origin}/#${encodeURIComponent(id)}`, { waitUntil: 'load' })
  await page.reload({ waitUntil: 'load' })
  await waitForWebUiReady(page)
  await page.waitForFunction(() => document.querySelector('[data-composer-notes-toggle]')?.textContent === '1 comment')
  const own = await sendFromComposer(page)
  assert.ok(own.includes('ADMIN-NOTE') && !own.includes('READER-NOTE'))
  assert.equal(await composerText(page), '')

  // 2. While Send reads the file again, another tab sends the notes, or they get another Session.
  await page.setRequestInterception(true)
  let hold = null, answer = null
  const held = []
  let reads = 0
  page.on('request', request => {
    const isFile = request.method() === 'GET' && decodeURIComponent(request.url()).includes('docs/guide.md')
    if (isFile) reads++
    if (isFile && answer) void request.respond(answer)
    else if (isFile && hold) held.push(request)
    else void request.continue()
  })
  const release = () => { hold = null; for (const request of held.splice(0)) void request.continue() }
  const second = await tab()
  await open(page)
  await add(page, 'Stop the timer.', 'SENT-ONCE')
  hold = true
  await page.click('[data-notes-send]')
  await until(() => held.length > 0, 'the file being read')
  assert.ok((await sendFromComposer(second)).includes('SENT-ONCE'))
  const count = received.length
  await page.bringToFront()
  release()
  await sleep(1200)
  assert.equal(received.length, count)
  assert.ok(await page.$('[data-file-viewer]'))
  // None are left, so there is nothing to say.
  assert.equal(await page.$('[data-notes-bar]'), null)

  await add(page, 'Stop the timer.', 'MOVED')
  hold = true
  await page.click('[data-notes-send]')
  await until(() => held.length > 0, 'the file being read')
  await page.click('[data-notes-target]')
  await page.type('[data-notes-bar] [data-session-selector-input]', 'Website')
  await page.waitForSelector(`[data-session-option="${other}"]`)
  await page.click(`[data-session-option="${other}"]`)
  release()
  await sleep(1200)
  assert.equal(received.length, count)
  assert.deepEqual([(await stored(page)).length, (await stored(page, other)).map(note => note.comment)], [0, ['MOVED']])
  assert.match(await page.$eval('[data-notes-bar] [role="alert"]', node => node.textContent), /comments changed/)
  await close(page)

  // A note written meanwhile isn't part of the batch and stays.
  await open(page)
  await add(page, 'Stop the timer.', 'FIRST')
  hold = true
  await page.click('[data-notes-send]')
  await until(() => held.length > 0, 'the file being read')
  await add(page, 'Start the timer.', 'MEANWHILE')
  const batch = received.length
  release()
  await until(() => received.length > batch, 'the batch')
  assert.ok(received.at(-1).includes('FIRST') && !received.at(-1).includes('MEANWHILE'))
  assert.deepEqual((await stored(page)).map(note => note.comment), ['MEANWHILE'])

  // 3. Two tabs on different versions place the note for themselves and write nothing.
  await open(page)
  await writeFile(guide, 'New first line.\n\n' + await readFile(guide, 'utf8'))
  await open(second)
  for (const target of [page, second]) await target.evaluate(() => {
    window.noteWrites = 0
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) { if (key.startsWith('foxwarm_doc_notes_v1')) window.noteWrites++; return set.call(this, key, value) }
  })
  for (const target of [page, second]) { await target.bringToFront(); await target.click('[data-notes-toggle]') }
  const listed = target => target.$eval('[data-notes-bar] [data-note]', node => node.textContent)
  assert.match(await listed(page), /Line 9/)
  assert.match(await listed(second), /Line 11/)
  await add(second, 'Stop the timer.', 'FROM-SECOND')
  await sleep(1200)
  assert.deepEqual([await page.evaluate(() => window.noteWrites), await second.evaluate(() => window.noteWrites) <= 'FROM-SECOND'.length + 1], [0, true])
  await close(second)
  await close(page)
  await sendFromComposer(page)

  // 4. A comment being written: Send takes it, Escape gives it up, closing and reloading keep it.
  await writeFile(guide, GUIDE)
  await open(page)
  await add(page, 'Stop the timer.', 'before')
  await page.click('[data-notes-toggle]')
  await page.click('[data-notes-bar] [data-note] button:has(svg.lucide-pencil)')
  await page.waitForSelector('[data-notes-bar] [data-note-comment]')
  await page.keyboard.type(' AND-AFTER')
  assert.match(await sendFromViewer(page), /before AND-AFTER/)
  assert.equal((await stored(page)).length, 0)

  await open(page)
  await add(page, 'Stop the timer.', 'original')
  await page.click('[data-note-marker="1"]')
  await page.waitForSelector('[data-note-comment]')
  await page.keyboard.type('GIVEN-UP')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[data-note-comment]'))
  assert.ok(await page.$('[data-file-viewer]'))
  assert.deepEqual((await stored(page)).map(note => [note.comment, note.draft]), [['original', undefined]])
  await start(page, 'Start the timer.', 'half a tho')
  await page.reload({ waitUntil: 'load' })
  await waitForWebUiReady(page)
  await open(page)
  assert.equal(await page.$eval('[data-note-comment]', field => field.value), 'half a tho')
  await page.type('[data-note-comment]', 'ught')
  const both = await sendFromViewer(page)
  assert.ok(both.includes('original') && both.includes('half a thought'))

  // Two tabs with the same comment open: the later one doesn't undo or bring back anything.
  await open(page)
  await add(page, 'Stop the timer.', 'shared')
  await open(second)
  const edit = async target => { await target.bringToFront(); await target.click('[data-note-marker="1"]'); await target.waitForSelector('[data-note-comment]') }
  const closed = target => target.waitForFunction(() => !document.querySelector('[data-note-comment]'))
  await edit(page)
  await edit(second)
  await second.keyboard.type(' by B')
  await second.click('[data-note-save]')
  await closed(second)
  await page.bringToFront()
  await page.keyboard.press('Escape')
  await closed(page)
  assert.deepEqual((await stored(page)).map(note => note.comment), ['shared by B'])
  await edit(page)
  await sendFromViewer(second)
  await page.bringToFront()
  await page.type('[data-note-comment]', '!')
  await closed(page)
  assert.deepEqual(await stored(page), [])
  await close(page)

  // 5. Sent without the viewer, lines are said to be unchecked; the viewer looks again.
  await open(page)
  await add(page, '4.5 days refunded', 'In hours.')
  await close(page)
  await writeFile(guide, 'Replaced.\n')
  assert.match(await sendFromComposer(page), /lines=\\"5\\" state=\\"unchecked\\">[^<]*4\.5 days refunded/)
  await writeFile(guide, GUIDE)
  await open(page)
  await add(page, '4.5 days refunded', 'In hours.')
  await close(page)
  // The row was edited, and its words now stand in another one.
  await writeFile(guide, GUIDE.replace('| Upgrade | 4.5 days refunded |', '| Upgrade | 4.7 days refunded |\n| Other | 4.5 days refunded |'))
  await open(page)
  assert.match(await sendFromViewer(page), /node=\\"master\\" state=\\"changed\\">[^<]*4\.5 days refunded/)
  await open(page)
  await add(page, 'Stop the timer.', 'Unreadable.')
  answer = { status: 500, contentType: 'application/json', body: '{}' }
  const failed = received.length
  await page.click('[data-notes-send]')
  await page.waitForFunction(() => document.querySelector('[data-notes-bar] [role="alert"]')?.textContent.includes('Try sending again'))
  assert.equal(received.length, failed)
  answer = null
  await rm(guide)
  assert.match(await sendFromViewer(page), /state=\\"changed\\">Stop the timer\.<\/quote>\\nUnreadable\./)

  // 6. A quoted line of plain text is shown; without notes, coming back doesn't read the file again.
  await writeFile(guide, GUIDE)
  await page.bringToFront()
  await page.evaluate((id, path) => window.foxwarmTest.sendMessage(`<quote file="${path}" node="master" lines="455">item 455</quote>\nWhy?`), id, guide.replace('guide.md', 'list.txt'))
  await page.waitForFunction(() => [...document.querySelectorAll('[data-message-quote-place]')].some(node => node.textContent.includes('Line 455')))
  await sleep(700)
  await (await page.$$('[data-message-quote-open]')).at(-1).click()
  await page.waitForFunction(() => [...document.querySelectorAll('[data-file-viewer] .cm-line')].some(line => line.textContent === 'item 455'))
  await close(page)
  await open(page)
  const comeBack = () => page.evaluate(() => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')) })
  let before = reads
  await comeBack()
  await sleep(500)
  assert.equal(reads, before)
  await add(page, 'Stop the timer.', 'Watched.')
  before = reads
  await comeBack()
  await sleep(500)
  assert.equal(reads, before + 1)
  await close(page)

  // 7. Someone else signs in from another tab: the pages the first person left open send nothing
  // of theirs, to a Session opened before (release) or never (website), and load anew.
  await second.close()
  // A new page loads only the latest turns; give it one with the file.
  const turns = received.length
  await fixture.api('POST', `/api/sessions/${id}/message`, { text: 'WRITE-AGAIN' })
  await until(async () => received.length >= turns + 2 && !(await fixture.api('GET', `/api/sessions/${id}/state`)).body.session.busy, 'the file again')
  // A page that has not heard yet, as when the event is late: only the credential itself tells.
  const asleep = await page.browserContext().newPage()
  await asleep.setViewport({ width: 1280, height: 860 })
  await asleep.evaluateOnNewDocument(() => {
    const listen = window.addEventListener
    window.addEventListener = function (type, ...rest) { if (type !== 'storage' && type !== 'focus') return listen.call(this, type, ...rest) }
  })
  await asleep.goto(`${fixture.origin}/#${encodeURIComponent(id)}`, { waitUntil: 'load' })
  await waitForWebUiReady(asleep)
  await open(asleep)
  await add(asleep, 'Stop the timer.', 'FOR-WEBSITE')
  await asleep.click('[data-notes-target]')
  await asleep.type('[data-notes-bar] [data-session-selector-input]', 'Website')
  await asleep.waitForSelector(`[data-session-option="${other}"]`)
  await asleep.click(`[data-session-option="${other}"]`)
  const moved = (await stored(asleep, other)).length
  assert.ok(moved > 0)
  await open(page)
  await add(page, 'Start the timer.', 'LEFT-BEHIND')
  await close(page)
  // And one whose first message is still uploading its file, its Session's send scope not yet known.
  const uploading = await page.browserContext().newPage()
  await uploading.setViewport({ width: 1280, height: 860 })
  await uploading.setRequestInterception(true)
  let holding = false
  const uploads = [], questions = [], posts = []
  uploading.on('request', request => {
    const { pathname } = new URL(request.url())
    if (pathname.endsWith('/message-scope')) void request.abort()
    else if (holding && pathname.endsWith('/api/upload')) uploads.push(request)
    else if (holding && pathname.endsWith('/auth/session')) questions.push(request)
    else {
      if (pathname.endsWith('/message')) posts.push(pathname)
      void request.continue()
    }
  })
  await uploading.goto(`${fixture.origin}/#${encodeURIComponent(third)}`, { waitUntil: 'load' })
  await waitForWebUiReady(uploading)
  const attached = join(fixture.root, 'attached.txt')
  await writeFile(attached, 'FIRST-PERSONS-FILE')
  await (await uploading.waitForSelector('[data-composer-file-input]')).uploadFile(attached)
  await uploading.waitForSelector('[data-composer-attachment-ref]')
  for (const target of [page, asleep, uploading]) await target.evaluate(() => { window.sameDocument = true })
  const quiet = received.length
  const signIn = async token => {
    const login = await page.browserContext().newPage()
    await login.goto(`${fixture.origin}/login.html`, { waitUntil: 'load' })
    await login.type('input[type="password"]', token)
    await login.click('button[type="submit"]')
    await waitForWebUiReady(login)
    return login
  }
  // The same person signing in again changes nothing.
  await (await signIn(fixture.token)).close()
  await sleep(500)
  assert.deepEqual([await page.evaluate(() => window.sameDocument), await composerText(page)], [true, '1 comment'])
  await uploading.bringToFront()
  holding = true
  await uploading.click('.foxwarm-chat-composer [contenteditable="true"]')
  await uploading.keyboard.type('FIRST-PERSONS-MESSAGE')
  await uploading.keyboard.down('Control'); await uploading.keyboard.press('Enter'); await uploading.keyboard.up('Control')
  await until(() => uploads.length > 0, 'the upload')
  // The server took the file from the first person; only its answer comes late.
  const form = new FormData()
  form.append('file', new Blob(['FIRST-PERSONS-FILE'], { type: 'text/plain' }), 'attachment1_attached.txt')
  const taken = await fetch(`${fixture.origin}/api/upload`, { method: 'POST', body: form, headers: { authorization: `Bearer ${fixture.token}` } })
  const uploadReply = await taken.text()
  assert.equal(taken.status, 200, uploadReply)
  const reader = await signIn('synthetic-reader')
  for (const request of uploads.splice(0)) await request.respond({ status: 200, contentType: 'application/json', body: uploadReply })
  await sleep(1200)
  // Not even asked: the server would refuse this one only for its file.
  assert.deepEqual([posts, received.length], [[], quiet])
  holding = false
  for (const request of questions.splice(0)) void request.continue()
  await uploading.waitForFunction(() => !window.sameDocument && document.querySelector('.foxwarm-chat-composer'), { polling: 100 })
  await page.waitForFunction(() => !window.sameDocument && document.querySelector('.foxwarm-chat-composer'), { polling: 100 })
  await asleep.evaluate(() => document.querySelector('[data-notes-send]')?.click())
  await asleep.waitForFunction(() => !window.sameDocument && document.querySelector('.foxwarm-chat-composer'), { polling: 100 })
  await sleep(1000)
  assert.equal(received.length, quiet)
  // Every page now has the reader's own comment from before, and only that.
  for (const target of [page, asleep, reader]) {
    await target.bringToFront()
    await target.click('[data-composer-notes-toggle]')
    assert.deepEqual(await target.$$eval('[data-composer-notes] [data-note]', notes => notes.map(note => note.textContent.includes('READER-NOTE'))), [true])
    await target.click('[data-composer-notes-toggle]')
  }
  const fromReader = await sendFromComposer(reader, 'As the reader.')
  assert.ok(fromReader.includes('READER-NOTE') && !fromReader.includes('LEFT-BEHIND'))
  // Nothing of the first person's was lost.
  assert.deepEqual([(await stored(page)).map(note => note.comment).includes('LEFT-BEHIND'), (await stored(page, other)).length], [true, moved])
  console.log('Document notes safety browser test passed.')
} catch (error) {
  if (process.env.FOXWARM_SCREENSHOT_DIR) { await mkdir(process.env.FOXWARM_SCREENSHOT_DIR, { recursive: true }); await page?.screenshot({ path: join(process.env.FOXWARM_SCREENSHOT_DIR, 'notes-safety-failure.png'), captureBeyondViewport: false }).catch(() => {}) }
  await fixture.retainDiagnostics?.()
  throw error
} finally {
  await fixture.cleanup()
  model.close()
}
