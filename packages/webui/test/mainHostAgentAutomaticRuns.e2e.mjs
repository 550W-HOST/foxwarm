// Management › Agents › Overview › Automatic runs with an owned Main: a real cron run and a real
// webhook delivery open the message they became, a failed run opens its timer, a chat channel is
// counted, and pausing works in place.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)

test('Agent automatic runs lead back to the message, timer or channel behind them', { timeout: 180_000 }, async () => {
  const fixture = await createHostFixture('agent-runs')
  const model = createServer((request, response) => {
    request.resume()
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Nothing to report.' }] }], usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  })
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve))
  try {
    const state = join(fixture.data, 'state'), config = join(state, 'config.yaml')
    await writeFile(config, await readFile(config, 'utf8') + 'access:\n  identities:\n    ci:\n      token: synthetic-ci\n      surfaces:\n        webhook: {session: ops, verify: bearer}\n')
    await writeFile(join(state, 'channels.json'), JSON.stringify({ channels: { 'team:room-1': { sessionId: 'main' }, 'team:room-2': { sessionId: 'main' }, 'webui:main': { sessionId: 'main' } } }))
    const timer = (id, fields) => ({ id, sessionId: 'ops', createdAt: 1, action: 'message', ...fields })
    await writeFile(join(state, 'timers.json'), JSON.stringify({ timers: [
      timer('minutely', { message: 'Check the queue', cron: '* * * * *' }),
      timer('twin', { message: 'Check the queue again', cron: '* * * * *' }),
      timer('gone', { message: 'Old report', cron: '0 1 1 * *', recentRuns: [{ at: Date.now() - 86_400_000, outcome: 'delivered', sessionId: 'deleted-session' }] }),
      ...Array.from({ length: 6 }, (_, index) => timer(`extra-${index}`, { message: `Extra ${index}`, cron: '0 2 1 * *' })),
      timer('monthly', { message: 'Check the links', cron: '0 10 1 * *', recentRuns: [{ at: Date.now() - 86_400_000, outcome: 'failed', error: 'Node build-1 is offline.' }] }),
    ] }))
    await fixture.start()
    await fixture.save(`default: local/model-a\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:${model.address().port}/v1\n    apiKey: synthetic-key\n    models: [model-a]\n`)
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    assert.ok((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'ops' })).status < 300)
    const timers = async () => (await fixture.api('GET', '/api/timers')).body.timers
    // A minute that began before the Session existed is a failed run; wait for the one after it then.
    let run, twin
    await until(async () => {
      const rows = await timers(), delivered = id => rows.find(row => row.id === id).recentRuns.find(run => run.outcome === 'delivered')
      return (run = delivered('minutely')) && (twin = delivered('twin'))
    }, 'both timers to run', 75_000)
    assert.equal(run.sessionId, 'ops', 'a message run keeps the Session that got it')
    const firedAt = encodeURIComponent(new Date(run.at).toISOString()), route = '/api/sessions/ops/history/delivery'
    let seq
    await until(async () => (seq = (await fixture.api('GET', `${route}?timerId=minutely&firedAt=${firedAt}&since=${run.at}`)).body.seq), 'the run to be found')
    assert.equal((await fixture.api('GET', `${route}?timerId=twin-0&firedAt=${firedAt}&since=1`)).body.seq, null)
    // Timers of one schedule fire in the same moment; each run finds its own message.
    let twinSeq
    await until(async () => (twinSeq = (await fixture.api('GET', `${route}?timerId=twin&firedAt=${encodeURIComponent(new Date(twin.at).toISOString())}&since=${twin.at}`)).body.seq), 'its message')
    assert.notEqual(twinSeq, seq)
    await fixture.api('PATCH', '/api/timers/twin', { sessionId: 'ops', paused: true })
    assert.equal((await fixture.api('GET', `${route}?firedAt=${firedAt}&since=1`)).status, 400)
    await fixture.api('PATCH', '/api/timers/minutely', { sessionId: 'ops', paused: true })
    // Inputs that arrive together share one turn, which names only the first of them. The timers are
    // paused and their turn is over before the webhook starts its own.
    const replies = async () => {
      const { session, messages } = (await fixture.api('GET', '/api/sessions/ops/history')).body
      return !session.busy && !session.queueLength && messages.at(-1)?.role === 'model' ? messages.filter(message => message.role === 'model').length : 0
    }
    const timerReplies = await until(replies, 'the timers to be answered')
    const posted = await fetch(fixture.origin + '/webhooks/ci', { method: 'POST', headers: { authorization: 'Bearer synthetic-ci', 'content-type': 'application/json', }, body: '{"build":7}' })
    assert.equal(posted.status, 202)
    await until(async () => await replies() > timerReplies, 'the webhook to be answered')

    const page = await fixture.openApp()
    await page.setViewport({ width: 1440, height: 900 })
    const openAgent = async () => {
      await page.click('[data-sidebar-nav="management"]')
      await chooseManagementSection(page, 'agents')
      await page.waitForSelector('[data-agent-runs] li')
      if (await page.$('[data-agent-runs-more]')) await page.click('[data-agent-runs-more]')
      await page.waitForSelector('[data-agent-run-webhook]')
    }
    await page.click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'agents')
    await page.waitForSelector('[data-agent-runs-more]')
    assert.equal((await page.$$('[data-agent-runs] li')).length, 5)
    await openAgent()
    const text = selector => page.$eval(selector, node => node.textContent)
    assert.match(await text('[data-agent-run-timer="minutely"]'), /Check the queue.*Resume/)
    assert.match(await text('[data-agent-run-timer="monthly"]'), /Failed.*View reason/)
    assert.match(await text('[data-agent-run-channel="team"]'), /2 chats.*Not running/)
    assert.equal(await page.$$eval('[data-agent-run-channel]', rows => rows.length), 1, 'the WebUI is not a channel here')
    if (shots) await page.screenshot({ path: join(shots, 'agent-runs.png') })

    await page.click('[data-agent-run-timer="minutely"] [data-agent-run-pause]')
    await until(async () => (await timers()).find(row => row.id === 'minutely').paused === false, 'the timer to resume')
    await page.click('[data-agent-run-timer="minutely"] [data-agent-run-pause]')

    await page.click('[data-agent-run-timer="monthly"] [data-agent-run-details]')
    await page.waitForSelector('[data-system-timer-inspector="monthly"]')
    await openAgent()
    // Its Session is gone, so the timer is what can still be shown.
    await page.click('[data-agent-run-timer="gone"] [data-agent-run-open]')
    await page.waitForSelector('[data-system-timer-inspector="gone"]')
    await openAgent()
    // A changed binding makes the page read the channels again.
    const reread = page.waitForRequest(request => request.url().endsWith('/api/agents/main/channels'), { timeout: 5000 })
    await fixture.api('POST', '/api/sessions/ops/message', { text: '/channel mode normal' })
    await reread
    for (const row of ['[data-agent-run-timer="minutely"]', '[data-agent-run-webhook="ci"]']) {
      await page.click(`${row} [data-agent-run-open]`)
      await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-composer-form')].some(form => form.getClientRects().length))
      await openAgent()
    }
    // The conversation names what started each turn and leads back to it.
    await page.click('[data-agent-run-webhook="ci"] [data-agent-run-open]')
    const source = kind => `[data-activity-trigger="${kind}"]`
    await page.waitForSelector(source('webhook'), { visible: true })
    if (shots) await page.screenshot({ path: join(shots, 'chat-source.png') })
    assert.equal(await text(source('webhook')), 'Webhook · ciView webhook')
    assert.match(await text(source('timer')), /^Timer · Check the queue( again)?View timer$/)
    await page.click(`${source('webhook')} [data-activity-trigger-open]`)
    await page.waitForSelector('[data-system-webhook-list]', { visible: true })
    await openAgent()
    await page.click('[data-agent-run-webhook="ci"] [data-agent-run-open]')
    await page.waitForSelector(source('timer'), { visible: true })
    for (const id of ['minutely', 'twin']) assert.equal((await fixture.api('DELETE', `/api/timers/${id}`, { sessionId: 'ops' })).status, 200)
    await page.click(`${source('timer')} [data-activity-trigger-open]`)
    await page.waitForFunction(() => document.querySelector('[data-system-gone]')?.textContent === 'This timer was deleted.')
    await openAgent()
    await page.click('[data-agent-runs-new]')
    await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')].some(editor => editor.getClientRects().length && editor.textContent.startsWith('/timer')))
    // The section in a tab of its own, without the Management Center, reads the webhooks itself.
    await page.goto('about:blank')
    await page.goto(`${fixture.origin}/#tab/manage:agents`, { waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-agent-runs-more]')
    await page.click('[data-agent-runs-more]')
    await page.waitForSelector('[data-agent-run-webhook="ci"]')
  } finally {
    await fixture.cleanup()
    model.close()
  }
})
