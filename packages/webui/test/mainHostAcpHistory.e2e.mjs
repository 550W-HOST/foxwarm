import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createHostFixture, until } from './mainHostFixture.mjs'
import { chatOpen, openPalette, revealed, typeQuery } from './globalSearchHelpers.mjs'

// Seed the pre-window shape through the same Session and Archive stores as a file installation.
// No model or external agent is needed for a read, a cleanup command or a restart.
async function seed(host) {
  await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({
    bot: { httpPort: host.port }, channels: { webui: {} }, acpRuntimes: { peer: { profile: 'antigravity', executable: process.execPath } },
  }))
  await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'] } } }))
  await host.start()
  const { body, status } = await host.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'rolling', runtime: 'peer' })
  assert.equal(status, 200)
  const { sessionId } = body
  await host.stop()
  const path = join(host.data, 'state/sessions', sessionId + '.json')
  const session = JSON.parse(await readFile(path, 'utf8'))
  const history = Array.from({ length: 1260 }, (_, index) => {
    const seq = index + 1
    return { role: index % 40 === 0 ? 'user' : 'model', parts: [{ text: `entry-${String(seq).padStart(4, '0')}` }], __meta: { seq, timestamp: 1700000000000 + index * 1000 } }
  })
  session.history = history
  session.meta.messageCount = history.length
  session.nextMessageSeq = history.length + 1
  session.externalRuntime = { ...session.externalRuntime, status: 'complete', contextId: randomUUID(), cwd: host.work, submittedThroughSeq: 1241, lastUserSeq: 1241 }
  await writeFile(path, JSON.stringify(session))
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', `
import json, sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executemany('insert into archive_messages(session_id,agent,seq,timestamp,role,message_json) values(?,?,?,?,?,?)',
        [(sys.argv[2],'main',m['__meta']['seq'],m['__meta']['timestamp'],m['role'],json.dumps(m)) for m in json.load(sys.stdin)])
`, join(host.data, 'state/archive-store.sqlite'), sessionId], { input: JSON.stringify(history) })
  await host.start()
  return { sessionId, path }
}

test('ACP opens only nearby history, reveals older messages in every view and honors deletion across restart', async () => {
  const host = await createHostFixture('acp-history')
  try {
    const { sessionId, path } = await seed(host)
    const initial = await host.api('GET', `/api/sessions/${sessionId}/history?tail=100`)
    assert.equal(initial.status, 200, initial.body.error)
    assert.equal(initial.body.messages.length, 100)
    const page = await host.openApp()
    const requests = [], errors = []
    page.on('pageerror', error => errors.push(error.message))
    const route = `/api/sessions/${encodeURIComponent(sessionId)}`
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.pathname === route + '/history') requests.push(url.search)
    })
    const atTail = () => page.waitForFunction(() => document.querySelector('[data-chat-timeline=committed]')?.innerText.includes('entry-1260'))
    for (const view of ['conversation', 'grouped', 'detailed']) {
      await page.evaluate(view => localStorage.setItem('foxwarm_timeline_view_v1', view), view)
      if (view !== 'conversation') await page.reload({ waitUntil: 'domcontentloaded' })
      await page.waitForFunction(() => !!window.foxwarmTest)
      await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
      await chatOpen(page, sessionId).catch(async error => {
        throw new Error(JSON.stringify({ view, errors, requests, page: await page.evaluate(() => document.body.innerText.slice(0, 500)) }), { cause: error })
      })
      await atTail()
      await page.waitForSelector('[data-continuous-history] button:not(:disabled)')
      await page.hover('.foxwarm-chat-messages')
      // The render window grows above the reader before reaching the source page boundary.
      await until(async () => {
        await page.mouse.wheel({ deltaY: -1100 })
        return page.$eval('[data-chat-timeline=committed]', element => element.innerText.includes('entry-1160'))
      }, `scroll across the first ${view} page`, 10000)
      await openPalette(page)
      await typeQuery(page, `${sessionId} msg#41`)
      await page.waitForSelector('[data-global-search-row="reference"]')
      await page.keyboard.press('Enter')
      await revealed(page, sessionId, 'entry-0041')
      await page.click('[data-chat-scroll-button="bottom"]')
      await atTail()
    }
    assert.ok(requests.filter(query => query === '?tail=100').length >= 3)
    assert.ok(requests.every(query => query.includes('tail=') || query.includes('afterSeq=')), JSON.stringify(requests))
    await page.close()
    await host.stop()
    const saved = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(saved.history.length, 200)
    await host.start()
    const first = async () => (await host.api('GET', route + '/history/continuous?beforeSeq=101')).body.messages[0]
    assert.equal((await first()).__meta.seq, 1)
    await host.api('POST', route + '/message', { text: '/session delete-messages 41' })
    await until(async () => (await first())?.__meta.seq === 42, 'older rows deleted')
    assert.equal((await host.api('GET', route + '/history/turns')).body.turns[0].seq, 81)
    assert.deepEqual(errors, [])
  } finally {
    await host.cleanup()
  }
})
