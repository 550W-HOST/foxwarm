// A finalized tool call without a result keeps one status line (Pending, Running, Done), so real
// sequential and parallel batches don't change height until their results commit. Records every
// painted frame of real Chat against an owned Main, at the bottom and scrolled up, then covers
// a page reload, Stop and a Main crash in the middle of a batch.
// TOOL_STATUS_VIEW=detailed|grouped|conversation, TOOL_STATUS_PHONE=1, TOOL_STATUS_EXPANDED=1,
// TOOL_STATUS_THEME=light|dark, TOOL_STATUS_LOCALE=en|zh-CN.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { createHostFixture, until, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const shots = screenshotDir(import.meta.url)
const view = process.env.TOOL_STATUS_VIEW || 'detailed'
const phone = !!process.env.TOOL_STATUS_PHONE
const mode = process.env.TOOL_STATUS_THEME || 'light'
const locale = process.env.TOOL_STATUS_LOCALE || 'en'
const measureOnly = !!process.env.TOOL_STATUS_MEASURE_ONLY
const label = [...(process.env.TOOL_STATUS_EXPANDED ? ['expanded'] : []), view, phone ? 'phone' : 'desktop', mode, locale].join('-')
const theme = JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
let activePage
const fixture = await createHostFixture('tool-status', {
  onPage: page => (activePage = page).evaluateOnNewDocument((view, theme, locale) => {
    localStorage.setItem('foxwarm_timeline_view_v1', view)
    localStorage.setItem('foxwarm_mobile_timeline_view_v1', view)
    localStorage.setItem('foxwarm_theme_selection_v3', theme)
    localStorage.setItem('foxwarm_locale_v1', locale)
  }, view, theme, locale),
})

const call = (id, name, args) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
const exec = (id, command) => call(id, 'exec', { command, summary: id, timeout: 60 })
const batches = {
  // Each read waits for earlier commands; the commands themselves can overlap.
  SEQUENTIAL: [
    exec('seq-a', 'sleep 1.2; echo one'),
    call('seq-read', 'read', { filePath: 'note.txt' }),
    exec('seq-b', "sleep 1.2; printf 'l1\\nl2\\nl3\\nl4\\n'"),
    call('seq-missing', 'read', { filePath: 'missing.txt' }),
    exec('seq-c', 'sleep 1.2; exit 3'),
    call('seq-write', 'write', { filePath: 'out.txt', content: 'x', overwrite: true }),
  ],
  PARALLEL: [exec('par-a', 'sleep 0.8; echo a'), exec('par-b', 'sleep 1.6; echo b'), exec('par-c', 'sleep 2.4; echo c')],
  RELOAD: [call('rel-read', 'read', { filePath: 'note.txt' }), exec('rel-long', 'sleep 9; echo long'), call('rel-after', 'read', { filePath: 'two.txt' })],
  STOP: [exec('stop-long', 'sleep 30'), call('stop-after', 'read', { filePath: 'note.txt' })],
  // A command alongside a script with a nested call and one without.
  SCRIPT: [
    exec('scr-wait', 'sleep 1.5; echo w'),
    call('scr-calls', 'run_script', { summary: 'scr-calls', code: 'call_tool("exec", {"command": "sleep 1.5; echo s", "summary": "nested"})\nreturn "done"' }),
    call('scr-none', 'run_script', { summary: 'scr-none', code: 'return "plain"' }),
  ],
  // Arguments arrive as a draft before the calls are final.
  STREAM: [
    call('str-a', 'exec', { summary: 'str-a', command: 'sleep 1.2; echo s', timeout: 60 }),
    call('str-read', 'read', { filePath: 'two.txt' }),
    call('str-b', 'exec', { summary: 'str-b', command: 'sleep 1.2; echo t', timeout: 60 }),
  ],
  APPROVE: [call('apr-read', 'read', { filePath: 'approve.txt' }), call('apr-edit', 'edit', { filePath: 'approve.txt', oldText: 'OLD', newText: 'NEW' }), call('apr-after', 'read', { filePath: 'two.txt' })],
  CRASH: [call('crash-read', 'read', { filePath: 'note.txt' }), exec('crash-long', 'sleep 20'), call('crash-after', 'read', { filePath: 'two.txt' })],
}
const failures = []
const model = createServer(async (request, response) => {
  try {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    const users = body.input.filter(row => row.role === 'user').map(row => JSON.stringify(row.content))
    const name = users.map(text => text.match(/RUN-([A-Z]+)/)?.[1]).filter(Boolean).at(-1)
    const calls = batches[name]
    const answered = !calls || body.input.some(row => row.type === 'function_call_output' && row.call_id === calls[0].call_id)
    const text = name ? `${name}-DONE` : Array.from({ length: 40 }, (_, index) => `FILLER line ${index + 1}`).join('\n\n')
    const output = answered ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] : calls
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    if (name === 'STREAM' && !answered) {
      const event = value => response.write('data: ' + JSON.stringify(value) + '\n\n')
      for (const [index, item] of calls.entries()) {
        event({ type: 'response.output_item.added', output_index: index, item: { ...item, arguments: '' } })
        const size = Math.ceil(item.arguments.length / 3)
        for (let at = 0; at < item.arguments.length; at += size) {
          await sleep(200)
          event({ type: 'response.function_call_arguments.delta', output_index: index, delta: item.arguments.slice(at, at + size) })
        }
        event({ type: 'response.output_item.done', output_index: index, item })
      }
      await sleep(500)
    }
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  } catch (error) { failures.push(error.stack); response.writeHead(500); response.end(String(error)) }
})

// One sample per painted frame: each batch card, the timeline and the scroll position.
const startRecording = (page, keys) => page.evaluate(keys => {
  const samples = window.__samples = []
  const container = document.querySelector('[data-chat-timeline="committed"]').closest('.overflow-y-auto')
  window.__container = container
  const marker = [...container.querySelectorAll('p')].filter(p => p.textContent.startsWith('FILLER line 40')).at(-1)
  const tick = () => {
    if (window.__samples !== samples) return
    const timeline = document.querySelector('[data-chat-timeline="committed"]')
    const all = [...timeline.querySelectorAll('.foxwarm-tool-card')]
    const cards = {}
    for (const card of all) {
      // Expanded headers run the purpose into the command, so match the known keys.
      const header = card.querySelector('.foxwarm-tool-header')?.textContent || ''
      const key = keys.find(key => header.includes(key))
      if (!key) continue
      const preview = card.querySelector('.foxwarm-tool-result-preview, .foxwarm-tool-expanded-content')
      const status = card.querySelector('[data-tool-status]')?.dataset.toolStatus
      const text = preview?.textContent || ''
      const tags = card.querySelectorAll('[data-tool-tag-tone]:not(.foxwarm-tool-tag)').length
      const running = /^(Running|正在运行)(\.\.\.|…)$/.test(text)
      const rect = card.getBoundingClientRect()
      // A later batch repeats some paths: the newest card wins.
      cards[key] = { height: rect.height, top: rect.top, status, tags, result: !status && !tags && !!preview && !running && text !== '' }
    }
    samples.push({
      at: performance.now(), cards, timeline: timeline.getBoundingClientRect().height, marker: marker?.getBoundingClientRect().top,
      fromBottom: container.scrollHeight - container.scrollTop - container.clientHeight,
    })
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}, keys)
const stopRecording = page => page.evaluate(() => { const samples = window.__samples; window.__samples = undefined; return samples })

async function screencast(page, name) {
  if (!shots) return async () => {}
  const client = await page.createCDPSession(), frames = []
  client.on('Page.screencastFrame', event => {
    frames.push({ at: event.metadata.timestamp, data: Buffer.from(event.data, 'base64') })
    void client.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {})
  })
  await client.send('Page.startScreencast', { format: 'png', maxWidth: 900, maxHeight: 900 })
  return async () => {
    await client.send('Page.stopScreencast'); await client.detach()
    if (frames.length < 2) return
    const delay = frames.map((frame, index) => Math.max(20, Math.min(1500, Math.round(((frames[index + 1]?.at ?? frame.at + 1.5) - frame.at) * 1000))))
    const size = await sharp(frames[0].data).metadata()
    const pages = await Promise.all(frames.map(frame => sharp(frame.data).resize(size.width, size.height, { fit: 'fill' }).png().toBuffer()))
    await sharp(pages, { join: { animated: true } }).webp({ quality: 60, delay, loop: 0 }).toFile(join(shots, name + '.webp'))
  }
}

/** Card and timeline heights hold from a call's appearance to its result, which never shrinks it. */
function measure(samples, keys) {
  const report = {}
  const changes = list => list.filter((value, index) => index === 0 || value !== list[index - 1])
  // A batch commits its results together.
  const committed = samples.findIndex(sample => keys.some(key => sample.cards[key]?.result))
  assert(committed > 0, 'frames before and after the results')
  for (const key of keys) {
    const first = samples.findIndex(sample => sample.cards[key])
    // Grouped may fold a settled batch afterwards; until the commit every card stays.
    assert(first >= 0 && samples.slice(first, committed).every(sample => sample.cards[key]), `${key} stays on screen once shown`)
    const height = sample => Math.round(sample.cards[key].height * 10) / 10
    const before = changes(samples.slice(first, committed).map(height))
    const after = changes(samples.slice(committed).filter(sample => sample.cards[key]).map(height))
    const statuses = changes(samples.slice(first).map(sample => sample.cards[key]?.status)).filter(Boolean)
    const moments = [...new Set(samples.slice(first).filter(sample => sample.cards[key]).map(sample => [samples.indexOf(sample) < committed ? sample.cards[key].status || 'no-line' : 'result', sample.cards[key].tags ? 'tags' : 'no-tags', height(sample)].join(' ')))]
    report[key] = { before, after, statuses, moments }
  }
  const appeared = samples.findIndex(sample => keys.every(key => sample.cards[key]))
  const timeline = [...new Set(samples.slice(appeared, committed).map(sample => Math.round(sample.timeline * 10) / 10))]
  return { cards: report, timeline, frames: samples.length }
}
function assertStable(result, singleLine, { draft = false, growing = [] } = {}) {
  for (const [key, card] of Object.entries(result.cards)) {
    // A streamed draft gains the status line once, when its call is final.
    // An expanded script lists its nested calls as they start.
    if (growing.includes(key)) assert(card.before.every((height, index) => !index || height > card.before[index - 1]), `${key} shrank before its result: ${JSON.stringify(card)}`)
    else if (draft) assert(card.before.length === 2 && card.before[1] > card.before[0], `${key} did not grow exactly once: ${JSON.stringify(card)}`)
    else assert.equal(card.before.length, 1, `${key} height changed before its result: ${JSON.stringify(card)}`)
    assert.equal(card.after.length, 1, `${key} height changed more than once: ${JSON.stringify(card)}`)
    assert(card.after[0] >= card.before.at(-1) - 0.5, `${key} shrank on its result: ${JSON.stringify(card)}`)
    if (singleLine.includes(key)) assert(Math.abs(card.after[0] - card.before.at(-1)) < 0.5, `${key} single-line result moved: ${JSON.stringify(card)}`)
  }
  // Draft cards arrive one by one, so only settled batches hold the timeline height.
  if (!draft && !growing.length) assert.equal(result.timeline.length, 1, 'timeline height changed during the batch: ' + result.timeline)
}

const statuses = page => page.$$eval('[data-chat-timeline="committed"] .foxwarm-tool-card', cards => cards
  .map(card => ({ status: card.querySelector('[data-tool-status]')?.dataset.toolStatus, height: card.getBoundingClientRect().height }))
  .filter(card => card.status))
const shot = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false }) }

let failed = false
try {
  if (shots) await mkdir(shots, { recursive: true })
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  await writeFile(fixture.modelPath, JSON.stringify({ default: 'local/wire', providers: { local: { providerType: 'openai-responses', apiKey: 'synthetic-model', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, asyncCompact: false, models: ['wire'] } } }))
  await writeFile(join(fixture.work, 'note.txt'), 'NOTE-ONE\n')
  await writeFile(join(fixture.work, 'two.txt'), 'NOTE-TWO\n')
  await writeFile(join(fixture.work, 'approve.txt'), 'OLD\n')
  await writeFile(join(fixture.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: confirm-edit\n    action: ask\n    match: {tool: {source: node, name: edit}}\n')
  await fixture.start()
  const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'tool-status' })
  assert.equal(created.status, 200)
  const sessionId = created.body.sessionId, route = '/api/sessions/' + encodeURIComponent(sessionId)
  const page = await fixture.openApp()
  await page.setViewport(phone ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1100, height: 800 })
  const open = async () => {
    await page.waitForFunction(() => window.foxwarmTest?.switchToSession)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), sessionId)
    await page.waitForSelector('[data-chat-timeline="committed"]')
  }
  await open()
  const history = async () => (await fixture.api('GET', route + '/history')).body
  const send = async text => assert((await fixture.api('POST', route + '/message', { text })).status < 300)
  const settled = text => until(async () => {
    const value = await history()
    return !value.session?.busy && JSON.stringify(value.messages).includes(text)
  }, text, 60000)
  // After the detached batch, explicitly resume follow before recording the next one.
  const bottom = async () => {
    const button = await page.$('[data-chat-scroll-button="bottom"]')
    if (button) await button.click()
  }
  await send('Fill the screen.'); await settled('FILLER line 40'); await sleep(500)

  const report = { label }
  const cardsVisible = view !== 'conversation'
  async function batch(name, keys, singleLine, { scrolledUp = false, record = false, draft = false, growing = [] } = {}) {
    await bottom(); await sleep(400)
    const stopCast = record ? await screencast(page, `${name.toLowerCase()}-${label}`) : async () => {}
    await send('RUN-' + name)
    // Conversation keeps calls inside a collapsed Activity, which gains no content of its own.
    if (!cardsVisible) {
      await settled(name + '-DONE')
      assert.equal(await page.$('[data-tool-status]'), null)
      return
    }
    await page.waitForSelector('[data-chat-timeline="committed"] .foxwarm-tool-card', { timeout: 10000 })
    if (process.env.TOOL_STATUS_EXPANDED && !draft) {
      await until(async () => (await statuses(page)).length === batches[name].length, name + ' cards')
      await page.$$eval('[data-chat-timeline="committed"] .foxwarm-tool-card', (cards, count) => cards.slice(-count)
        .forEach(card => card.querySelector('.foxwarm-tool-header-toggle').click()), batches[name].length)
      await sleep(400); await bottom(); await sleep(100)
    }
    await startRecording(page, keys)
    let anchored
    if (scrolledUp) {
      await sleep(400)
      // A real wheel gesture detaches the reader from the bottom.
      const box = await (await page.evaluateHandle(() => window.__container)).boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.wheel({ deltaY: -260 })
      await sleep(400)
      anchored = await page.evaluate(() => window.__samples.length)
    }
    if (record) { await sleep(900); await shot(page, `${name.toLowerCase()}-running-${label}`) }
    await settled(name + '-DONE'); await sleep(600)
    const samples = await stopRecording(page)
    await stopCast()
    if (record) await shot(page, `${name.toLowerCase()}-done-${label}`)
    const result = measure(samples, keys)
    if (scrolledUp) {
      const tail = samples.slice(anchored)
      result.anchorTops = [...new Set(tail.map(sample => Math.round(sample.marker)))]
      assert(tail[0].fromBottom > 100, 'the reader is scrolled up: ' + tail[0].fromBottom)
    } else result.maxFromBottom = Math.max(...samples.map(sample => Math.round(sample.fromBottom)))
    report[name] = result
    console.log(name, JSON.stringify(result))
    if (shots) await writeFile(join(shots, `${name.toLowerCase()}-frames-${label}.json`), JSON.stringify(samples))
    // TOOL_STATUS_MEASURE_ONLY records a baseline build without asserting.
    if (measureOnly) return
    assertStable(result, singleLine, { draft, growing })
    if (scrolledUp) assert.equal(result.anchorTops.length, 1, 'content above the batch moved: ' + result.anchorTops)
    else assert(result.maxFromBottom <= 1, 'left the bottom: ' + result.maxFromBottom)
  }
  await batch('SEQUENTIAL', ['seq-a', 'note.txt', 'seq-b', 'missing.txt', 'seq-c', 'out.txt'], ['missing.txt', 'out.txt'], { record: true })
  await batch('PARALLEL', ['par-a', 'par-b', 'par-c'], [], { scrolledUp: true })

  if (cardsVisible && !measureOnly) {
    await batch('SCRIPT', ['scr-wait', 'scr-calls', 'scr-none'], [], { record: true, growing: process.env.TOOL_STATUS_EXPANDED ? ['scr-calls'] : [] })
    await batch('STREAM', ['str-a', 'two.txt', 'str-b'], [], { record: true, draft: true })

    // An approval wait shows its notice instead of the Pending line.
    await bottom(); await send('RUN-APPROVE')
    const waiting = await until(async () => (await history()).session.runtimeState?.tool?.approval?.id, 'approval')
    await sleep(400)
    const approvalCards = () => page.$$eval('[data-chat-timeline="committed"] .foxwarm-tool-card', cards => cards.slice(-3).map(card => ({
      status: card.querySelector('[data-tool-status]')?.dataset.toolStatus || null,
      notice: /Review|审/.test(card.textContent), height: card.getBoundingClientRect().height,
    })))
    report.approval = await approvalCards()
    console.log('approval', JSON.stringify(report.approval))
    await shot(page, `approval-${label}`)
    assert.deepEqual(report.approval.map(card => [card.status, card.notice]), [['done', false], [null, true], ['pending', false]])
    assert((await fixture.api('POST', route + '/approvals/' + encodeURIComponent(waiting), { decision: 'approve' })).status < 300)
    await settled('APPROVE-DONE')
    // Reload while the second call runs: the first stays Done, the third Pending.
    await bottom(); await send('RUN-RELOAD')
    const three = async () => until(async () => {
      const list = await statuses(page)
      return list.map(card => card.status).join() === 'done,running,pending' && list
    }, 'done, running, pending')
    const live = await three()
    await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page); await open()
    const reloaded = await three(); await sleep(300)
    await shot(page, `reloaded-${label}`)
    assert.deepEqual(reloaded.map(card => card.height), live.map(card => card.height))
    report.reload = reloaded
    await settled('RELOAD-DONE')
    assert.deepEqual(await statuses(page), [])

    await send('RUN-STOP')
    await until(async () => (await statuses(page)).map(card => card.status).join() === 'running,pending', 'stop batch running')
    assert((await fixture.api('POST', route + '/stop')).status < 300)
    await until(async () => !(await history()).session?.busy, 'stopped')
    await until(async () => (await statuses(page)).length === 0, 'no status after Stop', 8000)

    await send('RUN-CRASH')
    await until(async () => (await statuses(page)).map(card => card.status).join() === 'done,running,pending', 'crash batch running')
    await fixture.crash(); await fixture.start()
    await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page); await open()
    await sleep(3000)
    report.afterCrash = { busy: (await history()).session?.busy, statuses: await statuses(page) }
    console.log('after crash', JSON.stringify(report.afterCrash))
    await shot(page, `after-crash-${label}`)
    assert(report.afterCrash.busy || report.afterCrash.statuses.length === 0, 'no lasting status after a restart')
  }
  assert.deepEqual(failures, [])
  if (shots) await writeFile(join(shots, `report-${label}.json`), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ result: 'Tool status lines keep batch heights stable', label }))
} catch (error) {
  failed = true
  if (activePage) await shot(activePage, `failure-${label}`).catch(() => {})
  console.error('Main output:\n' + (fixture.output ?? '').slice(-6000))
  throw error
} finally {
  try { await fixture.cleanup() } catch (error) { if (!failed) throw error; console.error('Cleanup also failed: ' + error.message) }
  model.closeAllConnections(); await new Promise(done => model.close(done))
}
