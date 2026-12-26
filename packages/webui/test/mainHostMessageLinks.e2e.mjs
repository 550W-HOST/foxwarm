// References in assistant replies, against a real Main: where each one leads and where they stay text.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { appendFile } from 'node:fs/promises'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { responsesHistory } from './ctlModelCalls.mjs'
import { chatOpen, delay, revealed, route, searchShows, seedSessions, shot, standIn } from './globalSearchHelpers.mjs'
import { screenshotDir } from './screenshots.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const shots = screenshotDir(import.meta.url)
const link = reference => `.foxwarm-chat-root[data-chat-session-id="release"] a[data-reference="${reference}"]`

function provider() {
  let sequence = 0
  const state = { reply: '' }
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const user = responsesHistory(JSON.parse(raw)).filter(item => item.role === 'user').at(-1)?.content?.map(part => part.text || '').join('') ?? ''
    const text = user.includes('Cite the sources') ? state.reply
      : user.includes('Filler') ? Array.from({ length: 30 }, (_, index) => `Filler line ${index}.`).join('\n\n')
      : 'Noted.'
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: `links-${++sequence}`, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 30, output_tokens: 5 } } }) + '\n\n')
  })
  return { state, server }
}

test('references in a reply open the message, Session, block or Task they name', async () => {
  const { state, server } = provider()
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const fixture = await createHostFixture('message-links')
  const api = fixture.api
  try {
    await appendFile(`${fixture.data}/state/config.yaml`, `access:
  identities:
    reviewer: {token: synthetic-reviewer, surfaces: {webui: {role: member, agents: [main]}}}
`).catch(() => {})
    const { long, fork, pdf } = await seedSessions(fixture)
    await fixture.save(`default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:${server.address().port}\n    apiKey: synthetic-links\n    models: [wire]\n`)
    const history = async id => (await api('GET', route(id) + '/history')).body
    const send = async (id, text, done) => {
      assert.equal((await api('POST', route(id) + '/message', { text })).status, 202)
      await until(async () => {
        const body = await history(id)
        return !body.session?.busy && !!JSON.stringify(body.messages?.at(-1))?.includes(done)
      }, text, 20_000)
    }
    const window_ = async (id, target) => (await api('GET', `/api/history/window?${new URLSearchParams({ sessionId: id, target })}`)).body
    const seqOf = async (id, marker) => (await history(id)).messages.find(message => JSON.stringify(message.parts).includes(marker)).__meta.seq

    await send('release', 'FIRST-QUESTION about the schedule', 'Noted.')
    await send('release', 'Filler please', 'Filler line 29')
    const own = await seqOf('release', 'FIRST-QUESTION')
    const far = (await window_(long, 'msg#5')).messages.find(message => message.__meta.seq === 5)
    const farMarker = /ORIGINAL-\d+/.exec(JSON.stringify(far.parts))[0]
    const gone = (await window_(fork, 'msg#3')).messages.find(message => message.__meta.seq === 3)
    const goneMarker = /(ORIGINAL|FORK)-\d+/.exec(JSON.stringify(gone.parts))?.[0]
    assert.ok(goneMarker, JSON.stringify(gone.parts))
    const summarized = (await window_(long, 'msg#40')).messages.find(message => message.__meta.seq === 40)
    const blockMarker = /ORIGINAL-\d+/.exec(JSON.stringify(summarized.parts))[0]
    const task = (await api('POST', '/api/tasks', { title: 'Confirm the release date' })).body.task.id
    assert.ok((await api('DELETE', route(fork))).status < 300)

    const references = {
      own: `msg#${own}`, range: `msg#${own}-${own + 1}`, other: `sessionId=${long} msg#5`,
      block: `sessionId=${long} B#1`, gone: `sessionId=${fork} msg#3`, task,
    }
    state.reply = `发布日期见 ${references.own}，原始讨论在 ${references.range}。

- 历史对话：\`${references.other}\`
- 摘要：${references.block}
- 已删除的分支：${references.gone}
- 跟进任务 ${references.task}。

改了 src/app.ts:18；代码块和链接保持原样：[msg#1](https://example.test)

\`\`\`
msg#2
\`\`\``
    await send('release', 'Cite the sources', '发布日期见')

    let page = await fixture.openApp()
    await page.setViewport({ width: 1200, height: 800 })
    await page.evaluate(standIn)
    const openRelease = async () => {
      await page.evaluate(() => window.foxwarmTest.switchToSession('release'))
      await chatOpen(page, 'release')
      await page.waitForSelector(link(references.own), { visible: true })
    }
    await openRelease()
    assert.deepEqual(await page.$$eval('.foxwarm-chat-root[data-chat-session-id="release"] a[data-reference]', links => links.map(item => item.getAttribute('data-reference'))), Object.values(references))
    assert.equal(await page.$eval(link(references.own), item => item.textContent), references.own)
    await page.mouse.move(2, 2)
    await shot(page, shots, 'reply-references')

    await page.click(link(references.own))
    await revealed(page, 'release', 'FIRST-QUESTION')
    assert.equal(await page.$('[data-history-search-view]'), null)

    await openRelease()
    await page.click(link(references.other))
    await revealed(page, long, farMarker)

    await openRelease()
    await page.click(link(references.gone))
    await searchShows(page, references.gone, goneMarker)

    // The seed has no CTX-BLOCK: the window lookup of B#1 is answered in the page.
    await openRelease()
    await page.evaluate(long => { window.__blocks[`${long} 1`] = { rawStartSeq: 40, rawEndSeq: 60, summary: 'Earlier work' } }, long)
    await page.click(link(references.block))
    await revealed(page, long, blockMarker)

    await openRelease()
    await page.click(link(references.task))
    await page.waitForFunction(() => document.querySelector('.tasks-detail-title')?.textContent.includes('Confirm the release date'))

    // A jump still looking its target up is dropped once the user goes elsewhere.
    const onTasks = () => page.evaluate(() => ({ task: document.querySelector('.tasks-detail-title')?.checkVisibility({ visibilityProperty: true }), hash: location.hash }))
    for (const [slow, reference] of [['/api/history/window', references.block], ['/api/session-list/by-id', references.other]]) {
      await openRelease()
      await delay(page, { [slow]: 1800 })
      await page.click(link(reference))
      await page.click(link(references.task))
      await page.waitForFunction(() => document.querySelector('.tasks-detail-title')?.textContent.includes('Confirm the release date'))
      const stayed = await onTasks()
      await sleep(3500)
      assert.deepEqual(await onTasks(), stayed, reference)
      await delay(page, {})
    }
    // Switching Sessions drops it too.
    await openRelease()
    await delay(page, { '/api/history/window': 1800 })
    await page.click(link(references.block))
    await page.evaluate(() => window.foxwarmTest.switchToSession('release'))
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), pdf)
    await chatOpen(page, pdf)
    await sleep(3500)
    await chatOpen(page, pdf)
    await delay(page, {})

    // A popup Chat has no App behind it: only this Session's own references link.
    await page.goto(`${fixture.origin}/?foxwarmPopup=chat&foxwarmPopupVersion=1&sessionId=release`)
    await waitForWebUiReady(page)
    await page.waitForSelector('a[data-reference]')
    assert.deepEqual(await page.$$eval('a[data-reference]', links => links.map(item => item.getAttribute('data-reference'))), [references.own, references.range])
    await page.click(`a[data-reference="${references.own}"]`)
    await revealed(page, 'release', 'FIRST-QUESTION')

    // After a move, references with the earlier ID are still this Session's own. A block that
    // isn't loaded goes to Search under the current ID, as a quote would.
    state.reply = 'Moved: sessionId=release msg#1 and sessionId=release B#9.'
    await send('release', 'Cite the sources again', 'Moved:')
    assert.equal((await api('POST', route('release') + '/message', { text: '/session move release shipped' })).status, 200)
    await until(async () => (await api('POST', '/api/session-list/by-id', { ids: ['release'] })).body.results?.[0]?.session?.id === 'shipped', 'the Session moved', 20_000)
    await page.goto(fixture.origin + '/#tab/chat:shipped')
    await waitForWebUiReady(page)
    const moved = reference => `.foxwarm-chat-root[data-chat-session-id="shipped"] a[data-reference="${reference}"]`
    await page.waitForSelector(moved('sessionId=release msg#1'), { visible: true })
    await page.evaluate(standIn)
    await page.click(moved('sessionId=release msg#1'))
    await revealed(page, 'shipped', 'FIRST-QUESTION')
    await page.click(moved('sessionId=release B#9'))
    await page.waitForFunction(() => [...document.querySelectorAll('[data-history-query-input]')].some(input => input.value === 'sessionId=shipped B#9'))

    // Members and Simple mode read the same text without links.
    const context = await page.browser().createBrowserContext()
    await context.setCookie({ name: 'foxwarm_token', value: 'synthetic-reviewer', url: fixture.origin, path: '/' })
    const member = await context.newPage()
    await member.setViewport({ width: 1200, height: 800 })
    await member.goto(fixture.origin + '/#tab/chat:shipped')
    await waitForWebUiReady(member)
    await member.waitForFunction(() => document.querySelector('.foxwarm-chat-messages')?.textContent.includes('发布日期见'))
    assert.equal(await member.$('a[data-reference]'), null)
    await context.close()

    assert.equal((await api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    await page.evaluate(() => localStorage.setItem('foxwarm_simple_topic_v1', 'shipped'))
    await page.goto(fixture.origin)
    await waitForWebUiReady(page)
    await page.waitForFunction(() => document.querySelector('.foxwarm-chat-messages')?.textContent.includes('发布日期见'))
    assert.equal(await page.$('a[data-reference]'), null)
    await fixture.stop()
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    server.close()
  }
})
