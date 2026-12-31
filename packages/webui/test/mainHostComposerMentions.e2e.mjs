// The composer's @ menu against a real Main with an official CLI Node: Sessions, Nodes, models,
// files and folders become references in the sent text, the scripted model receives exactly that
// text, and the message shows them again. All names are fictional.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const host = await createHostFixture('composer-mentions')
const shots = screenshotDir(import.meta.url)
const received = [], errors = [], pageErrors = []
let page, client, sessionId, otherId, suiteId
const home = join(host.root, 'laptop-home')

const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const input = JSON.parse(raw).input ?? []
    received.push(input.filter(row => row.role === 'user').flatMap(row => row.content ?? []).map(part => part.text ?? '').join('\n'))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Understood.' }] }], usage: { input_tokens: 35, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { errors.push(error.stack); response.destroy() }
})
model.listen(0, '127.0.0.1'); await once(model, 'listening')
await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}`, models: ['tide-large', 'tide-small'] } } }))

const editor = '.foxwarm-chat-composer-form .foxwarm-chat-composer-textarea', menu = '[data-composer-mentions]'
const rowOf = key => `${menu} [data-mention-row="${key}"]`
const chips = () => page.$$eval('.foxwarm-chat-composer-form [data-composer-reference-id]', nodes => nodes.map(node => [node.dataset.reference, node.getAttribute('aria-label')]))
const visible = selector => page.waitForSelector(selector, { visible: true })
const gone = selector => page.waitForSelector(selector, { hidden: true })
const text = selector => page.$eval(selector, node => node.textContent)
const noMatch = () => page.waitForFunction(() => /^(No matches\. Type @\.\/ or @~\/ to browse files\.|没有匹配项。输入 @\.\/ 或 @~\/ 可浏览文件。)$/.test(document.querySelector('[data-mention-note]')?.textContent))
const editorText = () => page.$eval(editor, node => node.textContent)
const shot = async name => { if (shots) { await sleep(350); await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false }) } }
const desktop = () => page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false })
const phone = (height = 844) => page.setViewport({ width: 390, height, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
const active = () => page.$eval(`${menu} [data-active="true"]`, node => node.dataset.mentionRow)
const groups = () => page.$$eval(`${menu} .fw-menu-header`, nodes => nodes.map(node => node.textContent))
const stored = id => page.evaluate(id => Object.entries(localStorage).filter(([key]) => key.includes('draft') && key.includes(id)).map(([, value]) => value).join('\n'), id)
async function clear() {
  await page.click(editor)
  await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control')
  await page.keyboard.press('Backspace')
  await page.waitForFunction(selector => !document.querySelector(selector).querySelector('[data-composer-reference-id]'), {}, editor)
}
async function show(id = sessionId, { locale, theme = 'light' } = {}) {
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
  if (locale) await page.evaluate(locale => localStorage.setItem('foxwarm_locale_v1', locale), locale)
  await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await visible(`[data-chat-session-id="${id}"] ${editor}`)
}
async function pick(query, key) { await page.keyboard.type(query); await visible(rowOf(key)); await page.click(rowOf(key)) }

before(async () => {
  await mkdir(join(home, 'proj/app/src'), { recursive: true }); await mkdir(join(home, 'agents/main'), { recursive: true })
  await writeFile(join(home, 'proj/app/README.md'), '# Tide tables\n'); await writeFile(join(home, 'proj/app/a & b.md'), 'both\n')
  await mkdir(join(home, 'many')); for (let index = 0; index < 60; index++) await writeFile(join(home, 'many', `entry-${index}.txt`), '')
  await mkdir(join(host.work, 'docs/guides'), { recursive: true }); await writeFile(join(host.work, 'docs/checklist.md'), '# Checklist\n'); await writeFile(join(host.work, 'docs/tide notes.md'), '')
  await mkdir(join(host.work, 'local/tiles'), { recursive: true })
  await mkdir(join(host.work, 'charts'), { recursive: true }); await writeFile(join(host.work, 'harbour.md'), '# Harbour\n')
  await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} }, access: { identities: {
    mira: { token: 'fictional-mira', surfaces: { webui: { role: 'member', agents: ['tide'] } } } } } }))
  await host.start()
  sessionId = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'planning' })).body.sessionId
  otherId = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'runtime-switch' })).body.sessionId
  assert.equal((await host.api('POST', `/api/sessions/${encodeURIComponent(otherId)}/message`, { text: '/session rename "切换 <运行> 方式"' })).status, 200)
  suiteId = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'suite' })).body.sessionId
  assert.equal((await host.api('POST', `/api/sessions/${encodeURIComponent(suiteId)}/message`, { text: '/session rename "Test suite"' })).status, 200)
  assert.equal((await host.api('POST', `/api/sessions/${encodeURIComponent(sessionId)}/cwd`, { cwd: host.work })).status, 200)
  const token = (await host.api('POST', '/api/nodes/onboarding/create', { fallbackUrl: host.origin, nodeId: 'laptop' })).body.authToken
  client = spawn(process.execPath, [resolve('packages/cli-node/dist/client.js'), '--host', host.origin, '--no-local-trigger', '--id', 'laptop', '--auth-token', token, '--credentials-file', join(home, 'credentials.json')], {
    cwd: home, stdio: 'ignore', env: { ...process.env, HOME: home, FOXWARM_AGENTS_DIR: join(home, 'agents') },
  })
  await until(async () => (await host.api('GET', '/api/nodes')).body.nodes.some(node => node.id === 'laptop' && node.online), 'laptop online', 30000)
  page = await host.openApp()
  page.on('pageerror', error => pageErrors.push(error.message))
  await desktop(); await show(otherId, { locale: 'en' }); await show()
})
after(async () => {
  try {
    if (client?.exitCode === null && client.signalCode === null) { const exited = once(client, 'exit'); client.kill('SIGKILL'); await exited }
    model.close()
    if (page) await host.stop()
  } finally { await host.cleanup() }
  assert.deepEqual(errors, []); assert.deepEqual(pageErrors, [])
})

test('the sentence from the request: four references, sent as written and shown again', async () => {
  await page.click(editor)
  await page.keyboard.type('让')
  await page.keyboard.type('@')
  await visible(rowOf(`session:${otherId}`)); await visible(rowOf('node:laptop')); await visible(rowOf('start:~/'))
  assert.deepEqual(await groups(), ['Sessions', 'Nodes', 'Models', 'Files'])
  await shot('menu-empty-desktop-light')
  await pick('运行', `session:${otherId}`)
  await gone(menu)
  await page.keyboard.type(' 开几个跑 @small')
  await visible(rowOf('model:local/tide-small'))
  assert.equal(await active(), 'model:local/tide-small')
  await shot('menu-search-desktop-light')
  await page.keyboard.press('Enter')
  await page.keyboard.type(' 的会话，在 @lap')
  await visible(rowOf('node:laptop')); await page.waitForFunction(selector => document.querySelector(selector)?.dataset.active === 'true', {}, rowOf('node:laptop'))
  await page.keyboard.press('Enter')
  await visible(rowOf('entry:proj'))
  assert.match(await text(menu), /Only laptop/)
  await page.keyboard.type('pro'); await page.waitForFunction(selector => document.querySelector(selector)?.dataset.active === 'true', {}, rowOf('entry:proj')); await page.keyboard.press('Tab')
  await visible(rowOf('entry:app')); await page.click(rowOf('entry:app'))
  await visible(rowOf('entry:README.md')); await visible(rowOf('folder'))
  await shot('menu-folder-desktop-light')
  assert.equal(await active(), 'folder')
  await page.keyboard.press('Enter')
  await gone(menu)
  await page.keyboard.type(' 整理潮汐表')
  assert.deepEqual(await chips(), [['session', '切换 <运行> 方式'], ['model', 'local/tide-small'], ['path', 'laptop:~/proj/app']])
  await shot('sentence-desktop-light')
  const expected = `让<ref session="${otherId}">切换 &lt;运行&gt; 方式</ref> 开几个跑 <ref model="local/tide-small"/> 的会话，在 <ref node="laptop" path="${home}/proj/app/"/> 整理潮汐表`
  await until(async () => (await stored(sessionId)).includes('laptop:~/proj/app'), 'draft saved')
  await show()
  assert.deepEqual((await chips()).map(([kind]) => kind), ['session', 'model', 'path'], 'the draft survives a reload')
  await page.click(editor); await page.keyboard.down('Control'); await page.keyboard.press('End'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
  await until(() => received.some(body => body.includes('整理潮汐表')), 'model request')
  assert(received.some(body => body.includes(expected)), received.join('\n---\n'))
  await visible('[data-message-reference="session"]')
  assert.deepEqual(await page.$$eval('[data-message-reference]', nodes => nodes.map(node => [node.tagName, node.textContent])), [
    ['BUTTON', '切换 <运行> 方式'], ['SPAN', 'local/tide-small'], ['BUTTON', `laptop:${home}/proj/app`]])
  // A long folder path is short on screen, whole when copied, and opens in place.
  const folder = 'button[data-message-reference="path"]', width = () => page.$eval(folder, node => node.getBoundingClientRect().width)
  assert.equal(await page.$eval(folder, node => node.title), `laptop:${home}/proj/app`)
  assert.equal(await page.$eval(folder, node => {
    const range = document.createRange(); range.selectNodeContents(node.closest('.foxwarm-user-message-bubble'))
    getSelection().removeAllRanges(); getSelection().addRange(range)
    const copied = getSelection().toString(); getSelection().removeAllRanges(); return copied.replace(/\s+/g, ' ').trim()
  }), `让 切换 <运行> 方式 开几个跑 local/tide-small 的会话，在 laptop:${home}/proj/app 整理潮汐表`)
  const before = await width()
  await page.click(folder); assert.equal(await page.$eval(folder, node => node.getAttribute('aria-expanded')), 'true'); assert(await width() > before)
  await page.click(folder); assert.equal(await width(), before)
  await shot('sent-desktop-light')
  // The title came from the first message, or is still the ID; neither shows a tag.
  assert(!(await page.evaluate(() => document.body.innerText)).includes('<ref'))
  await page.click('[data-message-reference="session"]')
  await visible(`[data-chat-session-id="${otherId}"] ${editor}`)
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
  await visible(`[data-chat-session-id="${sessionId}"] ${editor}`)
})

test('a file opens in the viewer; names are escaped; ./ starts at the working directory', async () => {
  await clear()
  await pick('@laptop:~/proj/app/a', 'entry:a & b.md')
  await page.keyboard.type(' @./')
  await visible(rowOf('entry:harbour.md')); assert.equal((await text(rowOf('folder'))).includes(host.work), true)
  await page.click(rowOf('entry:harbour.md'))
  await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
  await until(() => received.some(body => body.includes(`<ref node="laptop" path="${home}/proj/app/a &amp; b.md"/> <ref node="master" path="${host.work}/harbour.md"/>`)), 'file references')
  const file = await page.waitForSelector('button[data-message-reference="path"]:not([aria-expanded])'); await file.click()
  await visible('[role="dialog"]')
  await page.waitForFunction(() => document.querySelector('[role="dialog"]')?.textContent.includes('both'))
  await page.keyboard.press('Escape'); await gone('[role="dialog"]')
})

test('typing, Escape, no match, Backspace and undo leave ordinary text alone', async () => {
  await clear()
  await page.keyboard.type('mail ada@example.com or v1.@x')
  await sleep(400); assert.equal(await page.$(menu), null)
  await clear(); await page.keyboard.type('npm i @zzscope/pkg')
  await visible('[data-mention-note]')
  await page.keyboard.press('Enter'); assert.match(await page.$eval(editor, node => node.innerText), /@zzscope\/pkg\n/, 'Enter still writes a new line')
  await clear(); await page.keyboard.type('@small'); await visible(rowOf('model:local/tide-small'))
  await page.keyboard.press('Escape'); await gone(menu)
  await page.keyboard.type('x'); await sleep(300); assert.equal(await page.$(menu), null, 'closed for this @')
  await page.keyboard.type(' @tide'); await visible(menu)
  await page.keyboard.press('ArrowDown'); assert.notEqual(await active(), 'model:local/tide-large')
  await page.keyboard.press('ArrowUp'); await page.keyboard.press('Enter')
  assert.deepEqual(await chips(), [['model', 'local/tide-large']])
  await page.keyboard.press('Backspace')
  assert.deepEqual(await chips(), [])
  await page.keyboard.down('Control'); await page.keyboard.press('z'); await page.keyboard.up('Control')
  await page.waitForSelector('.foxwarm-chat-composer-form [data-composer-reference-id]')
  assert.equal(await page.$(menu), null, 'undo does not reopen the menu')
  await clear(); await page.keyboard.type('@/zz-none'); await gone(menu)
  await clear(); await page.keyboard.type('@laptop:~/many/'); await visible(rowOf('entry:entry-0.txt'))
  assert.equal((await page.$$(`${menu} [role="option"]`)).length, 51); assert.match(await text('[data-mention-note]'), /10 more/)
  await page.click('[data-mention-back]'); await visible(rowOf('entry:proj'))
  await page.click('[data-mention-back]'); await visible(rowOf('node:laptop'))
  await page.keyboard.press('Escape')
})

test('a folder of the working directory starts a path; Nodes and models with a slash keep their rows', async () => {
  await desktop(); await clear(); await page.keyboard.type('@har'); await visible(rowOf('entry:harbour.md'))
  await clear(); await page.keyboard.type('@docs/'); await visible(rowOf('entry:checklist.md')); await visible(rowOf('entry:guides'))
  assert.equal(await active(), 'folder'); assert.match(await text(rowOf('folder')), /docs$/)
  await shot('relative-desktop-light')
  await page.keyboard.type('che'); await visible(rowOf('entry:checklist.md')); await gone(rowOf('entry:guides')); await gone(rowOf('folder'))
  await shot('relative-filter-desktop-light')
  await page.keyboard.press('Enter')
  assert.deepEqual(await chips(), [['path', `master:${host.work}/docs/checklist.md`]])
  await clear(); await page.keyboard.type('@docs/tide no'); await visible(rowOf('entry:tide notes.md'))
  await clear(); await page.keyboard.type('@docs/'); await visible(rowOf('entry:guides')); await page.keyboard.type(' '); await gone(menu)
  await clear(); await page.keyboard.type('@docs/gui'); await visible(rowOf('entry:guides')); await page.keyboard.press('Enter'); await visible(rowOf('folder'))
  assert.match(await editorText(), /@\.\/docs\/guides\/$/)
  // The menu grows from the composer, so its header moves when the loading line leaves; a press on its way would miss.
  await gone('[data-mention-note]')
  await page.click('[data-mention-back]'); await visible(rowOf('entry:checklist.md'))
  // `local/` begins model keys and is a folder too.
  // Repeated: an @ typed right after another closed reads its folder again.
  for (let count = 0; count < 5; count++) { await clear(); await page.keyboard.type('@local/ti'); await visible(rowOf('model:local/tide-small')); await visible(rowOf('entry:tiles')) }
  await clear(); await page.keyboard.type('@laptop:~/proj/'); await visible(rowOf('entry:app'))
  await clear()
})

test('a folder lists whatever order the answers come in, also when the @ was closed or left meanwhile', async () => {
  await clear(); await page.setRequestInterception(true)
  let held = [], holds = () => false
  const nameOf = request => {
    const url = new URL(request.url())
    return url.pathname.endsWith('/session-list/search') ? 'search' : url.pathname.endsWith('/read-directory') ? url.searchParams.get('path').replace(host.work, '') || 'cwd' : null
  }
  const intercept = request => { const name = nameOf(request); if (name && holds(name)) held.push({ name, request }); else void request.continue() }
  // What the page has given up on meanwhile can no longer be answered.
  const answer = async name => {
    await until(() => held.some(item => item.name === name), `${name} is asked for`)
    const now = held.filter(item => item.name === name); held = held.filter(item => item.name !== name)
    for (const { request } of now) await request.continue().catch(() => {})
  }
  const listed = async () => { await visible(rowOf('entry:checklist.md')); await visible(rowOf('entry:guides')); assert.equal(await active(), 'folder') }
  page.on('request', intercept)
  // Right after interception is turned on a request can still pass unseen.
  let seen = false
  const probe = request => { if (request.url().endsWith('/?probe')) seen = true }
  page.on('request', probe)
  await until(async () => { await page.evaluate(() => fetch('/?probe').then(response => response.text())); return seen }, 'requests are intercepted')
  page.off('request', probe)
  try {
    for (const order of [['search', 'cwd', '/docs'], ['cwd', 'search', '/docs'], ['cwd', '/docs', 'search']]) {
      holds = () => true; await page.keyboard.type('@docs/')
      for (const name of order) { await answer(name); await sleep(100) }
      holds = () => false; for (const { name } of [...held]) await answer(name)
      await listed(); await clear(); await gone(menu)
    }
    // Deleted and written again while the page is busy: keys render at once, what React puts off has to
    // wait. The last @'s answers must be gone by then, or this one takes them for its own and never asks.
    await page.keyboard.type('@docs/'); await listed(); await sleep(400)
    const asked = [], count = request => { const name = nameOf(request); if (name) asked.push(name) }
    page.on('request', count)
    await page.evaluate(() => {
      const post = MessagePort.prototype.postMessage, later = []
      MessagePort.prototype.postMessage = function (...message) { later.push(() => post.apply(this, message)) }
      window.resumePage = () => { MessagePort.prototype.postMessage = post; for (const run of later) run() }
    })
    try {
      await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control'); await page.keyboard.press('Backspace')
      await page.keyboard.type('@docs/')
    } finally { await page.evaluate(() => window.resumePage()) }
    try { await until(() => ['cwd', '/docs', 'search'].every(name => asked.includes(name)), 'everything is asked again', 5000) } finally { page.off('request', count) }
    await listed(); await clear(); await gone(menu)
    // Closed while a folder is read, and written again at once.
    for (const waiting of ['cwd', '/docs']) {
      holds = name => name === waiting; await page.keyboard.type('@docs/'); await until(() => held.length > 0, `${waiting} is asked for`)
      holds = () => false; await clear(); await page.keyboard.type('@docs/'); await answer(waiting)
      await listed(); await clear(); await gone(menu)
    }
    // Back leaves a folder that is still loading; its late answer changes nothing.
    holds = name => name === '/docs/guides'; await page.keyboard.type('@docs/gui'); await visible(rowOf('entry:guides')); await page.keyboard.press('Enter')
    await visible('[data-mention-note]'); await page.click('[data-mention-back]'); await listed()
    await answer('/docs/guides'); await sleep(200); await listed()
  } finally {
    holds = () => false; for (const { request } of held) await request.continue().catch(() => {})
    page.off('request', intercept); await page.setRequestInterception(false)
  }
  await clear()
})

test('a folder is offered only once it is known to exist, so Enter never takes a sentence for a path', async () => {
  await clear()
  await page.setRequestInterception(true)
  const held = [], isFolder = request => request.url().includes('read-directory')
  const asked = request => new URL(request.url()).searchParams.get('path')
  // The working directory answers; every other folder waits.
  const intercept = request => isFolder(request) && asked(request) !== host.work ? void held.push(request) : request.continue()
  page.on('request', intercept)
  try {
    for (const sentence of ['@docs/ 请对照 /src/', '@docs/checklist.md and /tmp/', '@./docs/ 请对照 /src/', '@~/ 请对照 /src/', '@/tmp/ 请对照 /src/', '@laptop:~/ 请对照 /src/', '@laptop:/srv/ 请对照 /src/']) {
      await clear(); held.length = 0; await page.keyboard.type(sentence)
      await until(() => held.length > 0, 'a folder is asked for'); await sleep(400)
      assert.equal(await page.$(`${menu} [role="option"]`), null, sentence)
      await page.keyboard.press('Enter'); await page.keyboard.type('next')
      assert.deepEqual(await chips(), [], sentence)
      assert.match(await page.$eval(editor, node => node.innerText), new RegExp(`${sentence.slice(1).replaceAll('.', '\\.')}\\n+next`), sentence)
    }
    // Its parent's listing already names this one, and the working directory is where the Session is.
    for (const [typed, folder] of [['@docs/', '/docs'], ['@./', '']]) {
      await clear(); await page.keyboard.type(typed); await visible(rowOf('folder')); await page.keyboard.press('Enter')
      assert.deepEqual(await chips(), [['path', `master:${host.work}${folder}`]])
    }
  } finally {
    page.off('request', intercept); await page.setRequestInterception(false)
  }
  await clear()
})

test('a folder and an Agent of one name: the Sessions and the files both show', async () => {
  assert.equal((await host.api('POST', '/api/agents', { agentId: 'docs' })).status, 201)
  const id = (await host.api('POST', '/api/sessions', { agentId: 'docs', sessionId: 'chess' })).body.sessionId
  assert.equal(id, 'docs/chess')
  await clear(); await page.keyboard.type('@docs/'); await visible(rowOf(`session:${id}`)); await visible(rowOf('entry:checklist.md'))
  assert.deepEqual(await groups(), ['Sessions', 'Files']); assert.equal(await active(), 'folder')
  await shot('agent-and-folder-desktop-light')
  await page.keyboard.type('che'); await visible(rowOf('entry:checklist.md')); await visible(rowOf(`session:${id}`)); assert.equal(await active(), 'entry:checklist.md')
  await page.keyboard.type('ss'); await gone(rowOf('entry:checklist.md')); await visible(rowOf(`session:${id}`))
  await page.keyboard.press('Enter'); assert.deepEqual((await chips()).map(([kind]) => kind), ['session'])
  await clear(); await page.keyboard.type('@./docs/'); await visible(rowOf('entry:checklist.md')); await sleep(400); assert.equal(await page.$(rowOf(`session:${id}`)), null)
  await clear()
})

test('a name with spaces is found while it matches; a sentence after an @ is left alone', async () => {
  await clear()
  const searches = [], count = request => { if (request.url().includes('/session-list/search')) searches.push(new URL(request.url()).searchParams.get('q')) }
  page.on('request', count)
  try {
    await page.keyboard.type('@Test'); await visible(rowOf(`session:${suiteId}`))
    await page.keyboard.type(' '); await sleep(300); assert(await page.$(rowOf(`session:${suiteId}`)))
    await page.keyboard.type('su'); await sleep(300); assert.equal(await active(), `session:${suiteId}`)
    await shot('name-with-space-desktop-light')
    await page.keyboard.press('Enter'); assert.deepEqual(await chips(), [['session', 'Test suite']])
    await page.keyboard.type(' @Test'); await visible(rowOf(`session:${suiteId}`)); await page.keyboard.type(' p'); await gone(menu)
    searches.length = 0
    await page.keyboard.type('lease look at the tide tables again', { delay: 40 }); await sleep(400)
    assert.deepEqual(searches, []); assert.equal(await page.$(menu), null)
    // The caret going back to the name doesn't open the menu.
    for (let at = 0; at < 'please look at the tide tables again'.length + 1; at++) await page.keyboard.press('ArrowLeft')
    await sleep(300); assert.equal(await page.$(menu), null)
    await clear(); await page.keyboard.type('@张三 这段话一个字一个字地写下去', { delay: 200 }); await sleep(400)
    assert(searches.length <= 2, searches.join(' | ')); assert.equal(await page.$(menu), null)
    const before = received.length
    await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
    await until(() => received.slice(before).some(body => body.includes('@张三 这段话')), 'sent as written')
  } finally { page.off('request', count) }
})

test('nothing found: one line says how to browse, takes no key and ends at the space', async () => {
  await clear(); await page.keyboard.type('@check'); await noMatch()
  assert.equal(await page.$(`${menu} [role="option"]`), null)
  assert.match(await text(menu), /Esc dismiss/); assert.doesNotMatch(await text(menu), /Enter|select/)
  await shot('no-match-desktop-light')
  await page.keyboard.type(' '); await gone(menu)
  await clear(); await page.keyboard.type('@王五看一下这个问题吧'); await sleep(500); assert.equal(await page.$(menu), null)
  await clear(); await page.keyboard.type('@check'); await noMatch()
  const before = received.length
  await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
  await until(() => received.slice(before).some(body => body.includes('@check')), 'sent as text'); await gone(menu)
})

test('the same on a phone, in Chinese, typed with an input method', async () => {
  await phone(); await show(sessionId, { locale: 'zh-CN' }); await page.tap(editor); await clear()
  await page.keyboard.type('@docs/'); await visible(rowOf('entry:checklist.md')); await shot('relative-phone-light')
  await clear(); await page.keyboard.type('@Test su'); await visible(rowOf(`session:${suiteId}`)); await shot('name-with-space-phone-light')
  await page.tap(rowOf(`session:${suiteId}`)); assert.deepEqual(await chips(), [['session', 'Test suite']])
  // A tap on the chip leaves the keyboard with the editor, also once the chip is deleted.
  await page.tap(`${editor} [data-composer-reference-id] .foxwarm-reference-name`)
  await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control'); await page.keyboard.press('Backspace')
  await page.keyboard.type('still here'); assert.deepEqual(await chips(), []); assert.equal(await editorText(), 'still here')
  await clear(); await page.keyboard.type('@')
  const cdp = await page.createCDPSession()
  const compose = async (letters, words) => {
    await cdp.send('Input.imeSetComposition', { text: letters, selectionStart: letters.length, selectionEnd: letters.length })
    await cdp.send('Input.insertText', { text: words })
  }
  await compose('qie huan', '切换'); await visible(rowOf(`session:${otherId}`))
  await page.keyboard.type(' '); await sleep(300); assert(await page.$(rowOf(`session:${otherId}`)))
  await compose('kan kan', '看看'); await gone(menu)
  await clear(); await page.keyboard.type('@'); await compose('qing dan', '清单'); await noMatch(); await shot('no-match-phone-light')
  await clear(); await desktop(); await show(sessionId, { locale: 'en' })
})

test('copying a reference and pasting it keeps the chip', async () => {
  await clear(); await pick('@small', 'model:local/tide-small')
  await page.evaluate(selector => {
    const data = new DataTransfer(); data.setData('text/plain', 'use <ref model="local/tide-large"/> now')
    document.querySelector(selector).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, editor)
  assert.deepEqual(await chips(), [['model', 'local/tide-small'], ['model', 'local/tide-large']])
})

test('a long draft copied from the composer keeps its chips; the same text from elsewhere is a pasted block', async () => {
  await clear()
  for (let line = 0; line < 10; line++) { await page.keyboard.type('line'); await page.keyboard.press('Enter') }
  await pick('@small', 'model:local/tide-small')
  const copy = await page.evaluate(selector => {
    const node = document.querySelector(selector), data = new DataTransfer()
    getSelection().selectAllChildren(node); document.dispatchEvent(new Event('selectionchange'))
    return new Promise(done => setTimeout(() => {
      node.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }))
      done(Object.fromEntries([...data.types].map(type => [type, data.getData(type)])))
    }, 100))
  }, editor)
  assert.match(copy['text/plain'], /line\n<ref model="local\/tide-small"\/>$/)
  const paste = data => page.evaluate((selector, data) => {
    const transfer = new DataTransfer(); for (const [type, value] of Object.entries(data)) transfer.setData(type, value)
    document.querySelector(selector).dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
  }, editor, data)
  await clear(); await paste(copy); assert.deepEqual(await chips(), [['model', 'local/tide-small']])
  await clear(); await paste({ 'text/plain': copy['text/plain'] }); assert.deepEqual(await chips(), [])
  assert(await page.$(`${editor} [data-composer-pasted-text-id], ${editor} .foxwarm-composer-pasted-text-chip, .foxwarm-chat-composer-form [data-composer-pasted-text]`) || /pasted|characters/i.test(await editorText()), await editorText())
  await clear()
})

test('a Session without a working directory starts at its Node’s default one', async () => {
  const id = (await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'fresh' })).body.sessionId
  await show(id); await page.click(editor)
  const entry = async () => page.$$eval(`${menu} [data-mention-row^="entry:"]`, rows => rows.map(row => row.dataset.mentionRow))
  await page.keyboard.type('@'); await visible(rowOf('start:./'))
  // The model picked last comes first.
  assert.equal(await page.$eval(`${menu} [data-mention-row^="model:"]`, row => row.dataset.mentionRow), 'model:local/tide-small')
  await page.keyboard.type('./'); await visible(rowOf('entry:memory')); assert((await entry()).length > 0)
  assert.equal((await host.api('POST', `/api/sessions/${encodeURIComponent(id)}/node`, { nodeId: 'laptop' })).status, 200)
  await show(id); await clear(); await page.keyboard.type('@./')
  await visible('[data-mention-row="folder"]'); assert((await text(rowOf('folder'))).length > 'Use this folder'.length)
  const row = (await host.api('POST', '/api/session-list/by-id', { ids: [id], sessionIds: [id] })).body
  assert(!JSON.stringify(row).includes('"cwd":"/'), 'the default is not saved')
  await clear(); await show()
})

test('an input method composes in peace, and its Enter is its own', async () => {
  await clear(); await page.keyboard.type('@'); await visible(menu)
  const cdp = await page.createCDPSession(), before = received.length
  await cdp.send('Input.imeSetComposition', { text: 'yun', selectionStart: 3, selectionEnd: 3 })
  await page.evaluate(selector => document.querySelector(selector).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true })), editor)
  assert.deepEqual(await chips(), [])
  await cdp.send('Input.insertText', { text: '运行' })
  await visible(rowOf(`session:${otherId}`)); await page.waitForFunction(selector => document.querySelector(selector)?.dataset.active === 'true', {}, rowOf(`session:${otherId}`))
  await page.keyboard.press('Enter')
  assert.deepEqual((await chips()).map(([kind]) => kind), ['session']); assert.equal(received.length, before)
})

test('a failing source leaves only its own rows out; a slow folder never blocks typing', async () => {
  await clear()
  await page.setRequestInterception(true)
  const held = []
  let failing = true
  const intercept = request => {
    const url = request.url()
    if (url.includes('/session-list/search') && failing) return request.respond({ status: 500, body: '{}' })
    if (url.includes('read-directory') && url.includes('laptop')) { held.push(request); return }
    return request.continue()
  }
  page.on('request', intercept)
  try {
    await page.keyboard.type('@tide'); await visible(rowOf('model:local/tide-large'))
    assert.deepEqual(await groups(), ['Models'])
    // More typing asks again after a failure.
    await clear(); await page.keyboard.type('@run'); await sleep(400); failing = false
    await page.keyboard.type('time'); await visible(rowOf(`session:${otherId}`)); failing = true
    await clear(); await page.keyboard.type('@laptop:/'); await visible('[data-mention-note]')
    assert.match(await text('[data-mention-note]'), /Loading/)
    // The menu has already asked for `~` and `/` by now; only `/srv` is what it still waits for.
    await page.keyboard.type('srv/')
    let newer
    await until(() => (newer = held.find(request => new URL(request.url()).searchParams.get('path') === '/srv')), 'the newer folder is asked for')
    await newer.respond({ status: 504, contentType: 'application/json', body: '{"error":"Node service request timed out.","code":"NodeTimeout"}' })
    await page.waitForFunction(() => document.querySelector('[data-mention-note]')?.textContent.includes('timed out'))
    assert.match(await editorText(), /@laptop:\/srv\//)
    await visible('[data-mention-note] button')
  } finally { page.off('request', intercept); await page.setRequestInterception(false) }
})

test('the menu fits a phone with its keyboard open, in Chinese and in the dark', async () => {
  await phone(); await show(sessionId, { locale: 'zh-CN' }); await page.tap(editor)
  await clear(); await page.keyboard.type('@'); await visible(rowOf(`session:${otherId}`))
  assert.deepEqual(await groups(), ['会话', '节点', '模型', '文件'])
  await shot('menu-empty-phone-light')
  await phone(480); await sleep(300)
  const box = await page.$eval(menu, node => { const { top, bottom } = node.getBoundingClientRect(); return { top, bottom, limit: innerHeight, header: document.querySelector('[data-mobile-chat-header]').getBoundingClientRect().bottom } })
  assert(box.top >= Math.max(0, box.header) && box.bottom < box.limit, JSON.stringify(box))
  await shot('menu-keyboard-phone-light')
  await phone(); await page.keyboard.type('small'); await visible(rowOf('model:local/tide-small')); await shot('menu-search-phone-light')
  await page.tap(rowOf('model:local/tide-small'))
  await page.keyboard.type(' @laptop:'); await visible(rowOf('entry:proj')); await page.tap(rowOf('entry:proj')); await visible(rowOf('entry:app')); await shot('menu-folder-phone-light')
  await page.tap(rowOf('entry:app')); await visible(rowOf('entry:README.md')); await page.tap(rowOf('folder')); await gone(menu)
  assert.deepEqual((await chips()).map(([kind]) => kind), ['model', 'path'])
  await shot('sentence-phone-light')
  if (shots) {
    for (const [name, size] of [['desktop', desktop], ['phone', phone]]) {
      await size(); await show(sessionId, { theme: 'dark' }); await visible('[data-message-reference]'); await shot(`sent-${name}-dark`)
      if (name === 'phone') { await show(sessionId, { theme: 'light' }); await visible('[data-message-reference]'); await shot('sent-phone-light'); await page.tap('[data-message-reference="path"][aria-expanded]'); await shot('sent-expanded-phone-light'); await show(sessionId, { theme: 'dark' }) }
      await clear(); await page.keyboard.type('@'); await visible(rowOf(`session:${otherId}`)); await shot(`menu-empty-${name}-dark`)
      await page.keyboard.type('small'); await visible(rowOf('model:local/tide-small')); await shot(`menu-search-${name}-dark`); await page.keyboard.press('Enter')
      await page.keyboard.type(' @laptop:~/proj/'); await visible(rowOf('entry:app')); await shot(`menu-folder-${name}-dark`)
      await page.keyboard.type('app/'); await visible(rowOf('entry:README.md')); await visible(rowOf('folder')); await page.keyboard.press('Enter'); await shot(`sentence-${name}-dark`)
    }
  }
  await desktop(); await show(sessionId, { locale: 'en' })
})

test('a queued message keeps its references in the pending editor', async () => {
  await desktop(); await show(sessionId, { locale: 'en' }); await clear()
  const release = []
  const listener = model.listeners('request')[0]
  model.removeAllListeners('request'); model.on('request', (request, response) => { release.push(() => listener(request, response)) })
  try {
    await page.keyboard.type('hold on'); await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
    await until(() => release.length > 0, 'held turn')
    await pick('@small', 'model:local/tide-small'); await page.keyboard.type(' later')
    await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
    // Accepted while the turn runs, it waits in the timeline.
    await page.waitForFunction(() => [...document.querySelectorAll('[data-message-reference="model"]')].some(node => node.closest('pre, p, div')?.textContent.includes('later')))
    assert(!(await page.evaluate(() => document.body.innerText)).includes('<ref'))
    // Refused, it waits above the composer and opens in the pending editor with its chip.
    await page.setRequestInterception(true)
    const refuse = request => request.method() === 'POST' && request.url().endsWith('/message')
      ? request.respond({ status: 400, contentType: 'application/json', body: '{"error":"Refused for the test."}' }) : request.continue()
    page.on('request', refuse)
    try {
      await pick('@large', 'model:local/tide-large'); await page.keyboard.type(' refused')
      await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
      await page.waitForFunction(() => document.querySelector('[data-pending-row]')?.textContent.includes('local/tide-large refused'))
      await page.click('[data-pending-menu]')
      const edit = await page.waitForFunction(() => [...document.querySelectorAll('[role="menuitem"]')].find(item => /^Edit/.test(item.textContent)))
      await edit.click()
      await visible('[data-pending-edit] .foxwarm-composer-reference-chip')
    } finally { page.off('request', refuse); await page.setRequestInterception(false) }
  } finally { model.removeAllListeners('request'); model.on('request', listener); release.splice(0).forEach(run => run()) }
})

test('a member is offered only what the member may see', async () => {
  assert.equal((await host.api('POST', '/api/agents', { agentId: 'tide' })).status, 201)
  const mine = []
  for (const sessionId of ['charts', 'buoys']) mine.push((await host.api('POST', '/api/sessions', { agentId: 'tide', sessionId })).body.sessionId)
  const context = await page.browser().createBrowserContext(), admin = page
  try {
    page = await context.newPage(); await desktop()
    const forbidden = []
    page.on('response', response => { if (response.status() === 403) forbidden.push(response.url()) })
    await page.goto(host.origin, { waitUntil: 'networkidle0' })
    await page.type('input[type="password"]', 'fictional-mira'); await page.click('button[type="submit"]'); await waitForWebUiReady(page)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), mine[0]); await visible(`[data-chat-session-id="${mine[0]}"] ${editor}`)
    await page.click(editor); await page.keyboard.type('@')
    await sleep(800)
    const offered = await page.evaluate(selector => [...document.querySelectorAll(`${selector} [data-mention-row]`)].map(row => row.dataset.mentionRow), menu)
    assert(!offered.some(key => key.startsWith('node:')), offered.join())
    await page.keyboard.type('buoys'); await visible(rowOf(`session:${mine[1]}`))
    // Someone else's Session isn't found. With Code installed the member can browse files, and the menu says so.
    await clear(); await page.keyboard.type('@runtime')
    await page.waitForFunction(selector => { const node = document.querySelector(selector); return !node || node.textContent.includes('No matches') }, {}, menu)
    assert.equal(await page.$(`${menu} [role="option"]`), null)
    assert.deepEqual(forbidden.filter(url => /nodes|search|read-directory|by-id/.test(url)), [])
    console.log('member rows: ' + offered.join(', '))
  } finally { page = admin; await context.close(); await page.bringToFront() }
})

test('an offline Node can be named but not browsed', async () => {
  await desktop(); await show(sessionId, { locale: 'en' })
  const exited = once(client, 'exit'); client.kill('SIGKILL'); await exited
  await until(async () => (await host.api('GET', '/api/nodes')).body.nodes.some(node => node.id === 'laptop' && !node.online), 'laptop offline', 30000)
  await clear(); await page.keyboard.type('@laptop')
  await page.waitForFunction(selector => document.querySelector(selector)?.textContent.includes('Offline'), {}, rowOf('node:laptop'))
  await page.keyboard.press('Enter'); assert.deepEqual(await chips(), [['node', 'laptop']])
  await page.keyboard.type(' @laptop:~/'); await visible('[data-mention-note]')
  assert.match(await text('[data-mention-note]'), /offline/i)
  await page.keyboard.press('Escape')
})
