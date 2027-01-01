// Dragging Session rows with a real mouse, sampled every frame: neither the rows nor the list's
// scroll position move while a row is dragged out to a pane, whatever part of the list it comes
// from; at the list's top and bottom edges a drag inside the sidebar still scrolls it. A press
// keeps the pointer cursor until the drag starts, a click whose pointer slips is still a click, and
// a drag that left its row, or is cancelled, never opens it. A drop outside the list never lands on
// a row that is scrolled out of view.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { createHostFixture, restingBox, sleep, until } from './mainHostFixture.mjs'

const LIST = '[data-session-list-scroll-container]'
const row = id => `${LIST} [data-session-id="${id}"]`

test('dragging a Session leaves the list where it is', { timeout: 180_000 }, async () => {
  const fixture = await createHostFixture('session-drag')
  // Every finding of a run, so one failure doesn't hide the next.
  const problems = []
  const check = (label, actual, expected) => {
    try { assert.deepEqual(actual, expected) } catch { problems.push({ label, actual, expected }) }
  }
  try {
    await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9\n    models: [wire]\n')
    await fixture.start()
    const create = async (sessionId, parentSessionId) => {
      const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId, ...(parentSessionId ? { parentSessionId } : {}) })
      assert.equal(created.status, 200, JSON.stringify(created.body))
      return created.body.sessionId
    }
    for (let index = 0; index < 24; index++) await create(`below-${index}`)
    const parent = await create('parent')
    const children = []
    for (let index = 0; index < 6; index++) children.push(await create(`child-${index}`, parent))
    for (let index = 0; index < 24; index++) await create(`above-${index}`)
    const parentOf = async id => (await fixture.api('GET', `/api/sessions/${encodeURIComponent(id)}/state`)).body.session.parentSessionId ?? null

    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 800 })
    await page.waitForSelector(row(parent))
    // Every root and child shown.
    for (;;) {
      const more = await page.evaluate(list => {
        const button = [...document.querySelectorAll(list + ' button')].find(item => /^Show .*more/i.test(item.textContent.trim()))
        button?.click()
        return !!button
      }, LIST)
      if (!more) break
      await sleep(300)
    }
    if (!await page.$(row(children[5]))) await page.click(`${row(parent)} button[aria-expanded]`)
    await page.waitForSelector(row(children[5]))

    // Puts a row at a share of the list's height, then waits for the list to be still.
    const place = async (id, share) => {
      await page.mouse.move(700, 500)
      await page.evaluate((list, selector, share) => {
        const box = document.querySelector(list), item = document.querySelector(selector)
        box.scrollTop += item.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight * share
      }, LIST, row(id), share)
      await sleep(200)
      const box = await (await page.$(row(id))).boundingBox()
      return { x: box.x + box.width * 0.5, y: box.y + box.height / 2, height: box.height }
    }
    const watch = () => page.evaluate(list => {
      const look = () => {
        const box = document.querySelector(list)
        const rect = element => { const { left, top, width, height } = element.getBoundingClientRect(); return [left, top, width, height].map(value => Math.round(value * 10) / 10).join(' ') }
        return JSON.stringify({
          scroll: box.scrollTop, list: rect(box), height: box.scrollHeight,
          strips: [...document.querySelectorAll('[data-workbench-tab-strip], [role="tablist"]')].map(rect),
          rows: [...box.querySelectorAll('[data-session-id]')].map(item => `${item.dataset.sessionId} ${rect(item)}`),
        })
      }
      const states = window.__drag = { states: [look()], running: true }
      const frame = () => { if (!states.running) return; const now = look(); if (now !== states.states.at(-1)) states.states.push(now); requestAnimationFrame(frame) }
      requestAnimationFrame(frame)
    }, LIST)
    // What changed since `watch`, as a short description of each different frame.
    const changes = () => page.evaluate(() => {
      window.__drag.running = false
      const [first, ...later] = window.__drag.states.map(state => JSON.parse(state))
      return later.slice(0, 4).map(state => ({
        scroll: state.scroll - first.scroll, list: state.list === first.list ? undefined : [first.list, state.list],
        height: state.height - first.height, strips: JSON.stringify(state.strips) === JSON.stringify(first.strips) ? undefined : [first.strips, state.strips],
        rows: state.rows.filter((item, index) => item !== first.rows[index]).length,
      }))
    })
    const scrollTop = () => page.$eval(LIST, box => box.scrollTop)
    const cursor = id => page.evaluate(selector => getComputedStyle(document.querySelector(selector)).cursor, row(id))
    const dragging = () => page.waitForSelector('[data-session-drag-overlay]', { timeout: 5000 })
    const settled = async () => { await page.waitForFunction(() => !document.querySelector('[data-session-drag-overlay]')); await sleep(150) }
    const openTabs = () => page.$$eval('[data-tab-id^="chat:"]', tabs => tabs.map(tab => tab.dataset.tabId).sort())
    const current = () => page.evaluate(() => document.querySelector('[data-session-current]')?.dataset.sessionId ?? null)
    const centre = async () => {
      const box = await (await page.waitForSelector('[data-workbench-pane-drop="center"]')).boundingBox()
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    }

    // No gap between rows: one that grows above a resting pointer would leave it there with an arrow.
    await place(children[2], 0.5)
    await restingBox(page, row(children[2]))
    check('between rows', await page.evaluate(list => {
      const view = document.querySelector(list).getBoundingClientRect()
      const rows = [...document.querySelectorAll(`${list} [data-session-id]`)].map(item => item.getBoundingClientRect()).filter(box => box.top > view.top + 10 && box.bottom < view.bottom - 60)
      const under = rows.map(box => document.elementFromPoint(box.left + box.width / 2, box.top - 1))
      return [rows.length > 5, under.filter(element => !element.closest('[data-session-id]') || getComputedStyle(element).cursor !== 'pointer').length]
    }, LIST), [true, 0])

    // A press alone keeps the pointer cursor; the drag takes the grabbing one.
    let at = await place(children[2], 0.5)
    await page.mouse.move(at.x, at.y)
    check('cursor at rest', await cursor(children[2]), 'pointer')
    await page.mouse.down()
    await sleep(100)
    check('cursor while pressed', await cursor(children[2]), 'pointer')
    await page.mouse.move(at.x + 20, at.y, { steps: 4 })
    await dragging()
    check('cursor while dragged', await cursor(children[2]), 'grabbing')
    await page.keyboard.press('Escape')
    await settled()
    // The button is still down over the row: letting go doesn't open it.
    await page.mouse.move(at.x, at.y, { steps: 3 })
    await page.mouse.up()
    await sleep(200)
    check('released after Escape', await current(), null)

    // Out of the sidebar into the pane, from the middle and from both edges of the list. The
    // hand wavers a little, and rests on the way.
    for (const [share, child] of [[0.5, children[2]], [0.03, children[1]], [0.93, children[4]]]) {
      at = await place(child, share)
      const before = await scrollTop()
      assert.ok(before > 100, 'the list can scroll both ways')
      await watch()
      await page.mouse.move(at.x, at.y)
      await page.mouse.down()
      for (const [x, y] of [[4, -1], [10, 1], [30, -2], [45, 2], [60, -1]]) { await page.mouse.move(at.x + x, at.y + y); await sleep(60) }
      await dragging()
      const edge = await page.$eval(LIST, box => box.getBoundingClientRect().right)
      for (const x of [edge - 6, edge + 3, edge + 12]) { await page.mouse.move(x, at.y + 1, { steps: 3 }); await page.mouse.move(x, at.y - 1); await sleep(200) }
      const middle = await centre()
      await page.mouse.move(middle.x, middle.y, { steps: 10 })
      await sleep(200)
      check(`dragged out from ${share}`, await changes(), [])
      await page.mouse.up()
      await settled()
      check(`opened from ${share}`, (await openTabs()).includes(`chat:${child}`), true)
      check(`parent kept from ${share}`, await parentOf(child), parent)
      check(`list after the drop from ${share}`, await scrollTop(), before)
    }

    // Inside the sidebar the edges still scroll, both ways in one drag.
    at = await place(children[2], 0.5)
    const list = await (await page.$(LIST)).boundingBox()
    let from = await scrollTop()
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await page.mouse.move(at.x + 5, at.y + 10, { steps: 3 })
    await dragging()
    await page.mouse.move(at.x, list.y + list.height - 12, { steps: 12 })
    await sleep(700)
    const down = await scrollTop()
    check('scrolls at the bottom edge', down > from + 40, true)
    await page.mouse.move(at.x, list.y + 12, { steps: 12 })
    await sleep(900)
    check('scrolls at the top edge', await scrollTop() < down - 40, true)
    // Sideways out of the list from there, it stops at once.
    await page.mouse.move(list.x + list.width + 40, list.y + 12, { steps: 4 })
    await sleep(100)
    from = await scrollTop()
    await sleep(400)
    check('stops outside the list', await scrollTop(), from)
    await page.keyboard.press('Escape')
    await settled()
    await page.mouse.up()

    // Cancelled far from the dragged row: the list stays where the user scrolled it.
    at = await place(children[2], 0.5)
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await page.mouse.move(at.x + 5, at.y + 10, { steps: 3 })
    await dragging()
    await page.evaluate(list => { document.querySelector(list).scrollTop = 0 }, LIST)
    await sleep(100)
    await page.keyboard.press('Escape')
    await settled()
    check('cancelled out of sight', await scrollTop(), 0)
    await page.mouse.up()

    // Over the sidebar's own controls, a row scrolled out behind them isn't a place to drop.
    at = await place(children[2], 0.5)
    const toolbar = await (await page.$('[data-session-list-display-options]')).boundingBox()
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await page.mouse.move(at.x + 5, at.y - 10, { steps: 3 })
    await dragging()
    for (let y = toolbar.y - 30; y <= toolbar.y + toolbar.height; y += 5) {
      await page.mouse.move(toolbar.x, y)
      await sleep(40)
      if (await page.evaluate(() => [...document.querySelectorAll('[data-session-list-scroll-container] *')].some(item => item.textContent === 'Assign as child'))) problems.push({ label: 'a hidden row takes the drop', y })
    }
    await page.keyboard.press('Escape')
    await settled()
    await page.mouse.up()
    check('parent kept over the toolbar', await parentOf(children[2]), parent)

    // Out of its row and back to where it started: no click. A press that moves less than a drag needs is one.
    const shown = await current()
    at = await place(children[1], 0.4)
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await page.mouse.move(at.x, at.y + at.height * 1.5, { steps: 4 })
    await dragging()
    await page.mouse.move(at.x, at.y, { steps: 4 })
    await page.mouse.up()
    await settled()
    check('dropped on itself', [await current(), await parentOf(children[1])], [shown, parent])
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await page.mouse.move(at.x + 5, at.y)
    await page.mouse.up()
    await sleep(500)
    check('a press that moves a little opens the row', await current(), children[1])

    // Another row still takes a child, and nothing else in the sidebar takes a drop.
    at = await place(children[3], 0.5)
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await page.mouse.move(at.x + 8, at.y + 4, { steps: 3 })
    await dragging()
    check('no drop box', await page.evaluate(() => /top level|detach/i.test(document.querySelector('[data-session-list-scroll-container]').parentElement.parentElement.innerText)), false)
    const target = await (await page.$(row(children[2]))).boundingBox()
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 5 })
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent.includes('Assign as child'), {}, row(children[2]))
    await page.mouse.up()
    await until(async () => await parentOf(children[3]) === children[2], 'the dropped Session has its new parent')
    await settled()

    assert.deepEqual(problems, [])
  } catch (error) {
    if (problems.length) console.error(JSON.stringify(problems, null, 1))
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

function sessionsOf(fixture) {
  const api = async (method, path, body) => {
    const response = await fixture.api(method, path, body)
    assert.ok(response.status < 300, `${method} ${path}: ${response.status} ${JSON.stringify(response.body)}`)
    return response.body
  }
  const route = id => `/api/sessions/${encodeURIComponent(id)}`
  const create = async (sessionId, { parent, agentId = 'main', name, pinned } = {}) => {
    const id = (await api('POST', '/api/sessions', { agentId, sessionId, ...(parent ? { parentSessionId: parent } : {}) })).sessionId
    if (name) await api('POST', route(id) + '/name', { name })
    if (pinned) await api('POST', route(id) + '/pin', { pinned: true })
    return id
  }
  const state = async id => (await api('GET', route(id) + '/state')).session
  const parentOf = async id => (await state(id)).parentSessionId ?? null
  return { api, route, create, state, parentOf }
}

function dragging(page) {
  const box = async id => (await page.waitForSelector(row(id), { visible: true })).boundingBox()
  const childHint = id => page.$eval(row(id), item => item.textContent.includes('Assign as child'))
  const lift = async id => {
    const at = await box(id)
    await page.mouse.move(at.x + at.width * 0.4, at.y + at.height / 2)
    await page.mouse.down()
    await page.mouse.move(at.x + at.width * 0.4 + 10, at.y + at.height / 2, { steps: 3 })
    await page.waitForSelector('[data-session-drag-overlay]', { timeout: 5000 })
  }
  const over = async id => {
    // Near an edge the list scrolls under the pointer; aim again once it rests.
    for (let previous; ;) {
      const at = await box(id)
      await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2, { steps: 5 })
      await sleep(300)
      if (previous === at.y) return childHint(id)
      previous = at.y
    }
  }
  const settled = async () => { await page.waitForFunction(() => !document.querySelector('[data-session-drag-overlay]')); await sleep(200) }
  return { box, childHint, lift, over, settled }
}

// Dropping on the Pinned section changes the real parent, whatever is pinned; and a row's hover
// text is its whole name, only while the row cuts it off.
test('a Session dropped on a pinned one becomes its child', { timeout: 180_000 }, async () => {
  const fixture = await createHostFixture('session-drag-pinned')
  try {
    await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9\n    models: [wire]\n')
    await fixture.start()
    const { api, route, create, state, parentOf } = sessionsOf(fixture)
    const LONG = 'Compare the storage layouts of the three candidate databases before the review'
    await api('POST', '/api/agents', { agentId: 'second' })
    for (let index = 0; index < 20; index++) await create(`filler-${index}`)
    const owner = await create('owner')
    const lifted = await create('lifted', { parent: owner, pinned: true })
    const pinned = await create('pinned', { pinned: true })
    const tree = await create('tree', { pinned: true })
    const leaf = await create('leaf', { parent: tree })
    const foreign = await create('foreign', { agentId: 'second', name: 'Elsewhere' })
    const long = await create('long', { name: LONG })
    const [first, second, short] = [await create('first'), await create('second-drop'), await create('short', { name: 'Short' })]

    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 800 })
    await page.waitForSelector(row(first))
    const { box, lift, over, settled } = dragging(page)
    const cancel = async () => { await page.keyboard.press('Escape'); await settled(); await page.mouse.up() }
    const places = id => page.$$eval(row(id), items => items.map(item => item.closest('[data-session-section], [data-session-group]')?.dataset.sessionSection ?? 'group'))
    const drop = async (id, parent) => {
      const scroll = await page.$eval(LIST, list => list.scrollTop)
      await page.mouse.up()
      await until(async () => await parentOf(id) === parent, `${id} moved under ${parent}`)
      // Shown once, with the pinned rows, right where its new parent is.
      await page.waitForFunction((list, id) => {
        const items = document.querySelectorAll(`${list} [data-session-id="${id}"]`)
        return items.length === 1 && items[0].closest('[data-session-section]')?.dataset.sessionSection === 'pinned'
      }, { timeout: 10_000 }, LIST, id)
      await settled()
      assert.equal(await page.$eval(LIST, list => list.scrollTop), scroll, 'the list keeps its place')
    }

    // Hover text: only for a name that is cut off, on the whole row; parts of the row keep theirs.
    const hover = async (id, share) => {
      const at = await box(id)
      await page.mouse.move(at.x + at.width * share, at.y + at.height / 2, { steps: 3 })
      return page.evaluate(selector => {
        const row = document.querySelector(selector)
        return { shown: [...document.querySelectorAll(':hover')].at(-1).closest('[title]:not([title=""])')?.title ?? null, row: row.title,
          described: document.getElementById(row.getAttribute('aria-describedby'))?.textContent }
      }, row(id))
    }
    for (const share of [0.02, 0.4]) assert.deepEqual(await hover(long, share), { shown: LONG, row: LONG, described: 'Drag with a mouse or finger to move it.' })
    assert.deepEqual(await hover(short, 0.4), { shown: null, row: '', described: 'Drag with a mouse or finger to move it.' })
    assert.equal((await hover(pinned, 0.4)).shown, null)
    const tag = await (await page.$(`${row(foreign)} [data-session-agent-tag]`)).boundingBox()
    await page.mouse.move(tag.x + tag.width / 2, tag.y + tag.height / 2)
    assert.match(await page.evaluate(() => [...document.querySelectorAll(':hover')].at(-1).closest('[title]').title), /second/)

    // On a pinned Session without children, then on a child shown under another pinned one.
    await page.$eval(LIST, list => { list.scrollTop = 12 })
    await lift(first)
    assert.equal(await over(pinned), true)
    await drop(first, pinned)
    assert.deepEqual([(await state(pinned)).pinned ?? false, (await state(first)).pinned ?? false, await parentOf(pinned)], [true, false, null])
    if (!await page.$(row(leaf))) await page.click(`${row(tree)} button[aria-expanded]`)
    await lift(second)
    assert.equal(await over(leaf), true)
    await drop(second, leaf)

    // A pinned Session itself isn't reparented, and nothing goes under its own descendant, although
    // that one is pinned and so isn't shown below it.
    await lift(pinned)
    assert.equal(await over(tree), false)
    await cancel()
    await page.$eval(row(owner), item => item.scrollIntoView({ block: 'center' }))
    if (!await page.$eval(LIST, list => list.scrollTop < 40)) await page.setViewport({ width: 1280, height: 1400 })
    await lift(owner)
    assert.equal(await over(lifted), false)
    await cancel()
    assert.deepEqual([await parentOf(pinned), await parentOf(owner), await parentOf(lifted)], [null, null, owner])

    // Unpinned, the parent keeps its child: the relation isn't part of the pin.
    await api('POST', route(pinned) + '/pin', { pinned: false })
    await page.waitForFunction(selector => document.querySelector(selector)?.closest('[data-session-section]')?.dataset.sessionSection === 'sessions', {}, row(pinned))
    assert.equal(await parentOf(first), pinned)
    await page.waitForFunction(selector => document.querySelector(selector)?.closest('[data-session-section]')?.dataset.sessionSection === 'sessions', {}, row(first))
    await api('POST', route(pinned) + '/pin', { pinned: true })

    // Grouped by Agent: not onto another group's row, but onto a pinned one, which keeps the Agent.
    await page.evaluate(() => localStorage.setItem('foxwarm_session_list_grouping_v1', 'agent'))
    await page.setViewport({ width: 1280, height: 1400 })
    await page.reload({ waitUntil: 'networkidle0' })
    await page.waitForSelector('[data-session-group="second"]')
    for (const group of ['main', 'second']) {
      const collapsed = await page.$(`[data-session-group="${group}"] [data-session-group-toggle][aria-expanded="false"]`)
      if (collapsed) await collapsed.click()
    }
    await page.waitForSelector(row(short))
    await page.waitForSelector(row(foreign))
    assert.deepEqual(await places(foreign), ['group'])
    await lift(foreign)
    assert.equal(await over(short), false)
    assert.equal(await over(pinned), true)
    await drop(foreign, pinned)
    assert.equal((await state(foreign)).agent, 'second')
    assert.ok(await page.$(`${row(foreign)} [data-session-agent-tag="second"]`), 'its row names its Agent')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

// Drops that settle late, badly or in turn: each new parent opens once the server has moved the
// Session, the list then rests, a refused move changes nothing, and a row under the floating hint
// takes no drop.
test('drops in turn, refused, under the hint and answered late', { timeout: 180_000 }, async () => {
  const model = createServer(async (request, response) => {
    for await (const _ of request) { /* Every turn asks the same. */ }
    const output = [{ type: 'function_call', call_id: 'ask', name: 'ask_user', arguments: JSON.stringify({ afterAsk: 'wait', questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] }) }]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  })
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  const fixture = await createHostFixture('session-drag-late')
  try {
    await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:${model.address().port}\n    models: [wire]\n`)
    await fixture.start()
    const { route, api, create, parentOf } = sessionsOf(fixture)
    const fillers = []
    for (let index = 0; index < 30; index++) fillers.push(await create(`filler-${index}`))
    const middle = await create('chain-middle', { parent: await create('chain-top') })
    const chainEnd = await create('chain-end', { parent: await create('chain-grand', { parent: middle }), pinned: true })
    const existing = await create('chain-existing', { parent: chainEnd })
    const top = await create('top', { pinned: true })
    const busy = await create('busy', { pinned: true })
    const busyChild = await create('busy-child', { parent: busy })
    const asking = await create('asking')
    const [one, two, three, four, five] = [await create('one'), await create('two'), await create('three'), await create('four'), await create('five')]
    await api('POST', route(asking) + '/message', { text: 'Ask me' })

    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 1400 })
    await page.waitForSelector(`${LIST} [data-session-section="questions"] [data-session-id="${asking}"]`)
    const { lift, over, settled, childHint } = dragging(page)
    let requests = []
    page.on('request', request => { const path = new URL(request.url()).pathname; if (/\/session-list\//.test(path)) requests.push(path.split('/').at(-1)) })
    const count = name => requests.filter(item => item === name).length
    const dialogs = []
    page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.accept() })
    const onto = async (id, target) => { await lift(id); assert.equal(await over(target), true, `${target} takes ${id}`); requests = []; await page.mouse.up() }

    // Twice in turn, each onto a Session that had no children: first under a pinned one, then under
    // one that waits for an answer. Both children show, and the list stops asking the server.
    for (const [root, child, grandchild] of [[top, one, two], [asking, three, four]]) {
      await onto(child, root)
      await page.waitForSelector(row(child))
      await until(async () => await parentOf(child) === root, `${child} moved`)
      await page.waitForFunction((child, root) => document.querySelector(child)?.closest('[data-session-section]') === document.querySelector(root).closest('[data-session-section]'), {}, row(child), row(root))
      await settled()
      await onto(grandchild, child)
      await until(async () => await parentOf(grandchild) === child, `${grandchild} moved`)
      await page.waitForFunction((child, root) => document.querySelector(child)?.closest('[data-session-section]') === document.querySelector(root).closest('[data-session-section]'), {}, row(grandchild), row(root))
      await settled()
      await sleep(1000)
      const asked = { children: count('children'), sidebar: count('sidebar') }
      assert.ok(asked.children >= 1 && asked.children <= 6 && asked.sidebar <= 6, `${grandchild}: ${JSON.stringify(asked)}`)
      await sleep(1500)
      assert.deepEqual({ children: count('children'), sidebar: count('sidebar') }, asked, 'the list rests')
      assert.ok(await page.$(row(child)) && await page.$(row(grandchild)))
    }

    // The list doesn't know the rows between, so the server refuses the loop: the reason shows and
    // the target stays closed.
    assert.equal(await page.$(row(middle)), null)
    assert.equal(await page.$(row(existing)), null)
    await onto('chain-top', chainEnd)
    await until(() => dialogs.length === 1, 'the refusal')
    assert.match(dialogs[0], /Could not move that session there\.[\s\S]*parent\/child loop/)
    await settled()
    await sleep(600)
    assert.equal(await parentOf('chain-top'), null)
    assert.equal(await page.$(row(existing)), null)

    // The parent opens with the server's answer, not with the drop, and a choice made meanwhile stands.
    await page.evaluate(() => {
      const real = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        const response = await real(input, init)
        while (window.__late && /\/move$/.test(String(input))) await new Promise(done => setTimeout(done, 10))
        return response
      }
      window.__late = true
    })
    const toggle = `${row(busy)} button[aria-expanded]`
    if (await page.$eval(toggle, button => button.getAttribute('aria-expanded')) === 'true') await page.click(toggle)
    await page.waitForFunction(selector => !document.querySelector(selector), {}, row(busyChild))
    await onto(five, busy)
    await until(async () => await parentOf(five) === busy, 'five moved')
    await settled()
    assert.equal(await page.$(row(busyChild)), null)
    await page.click(toggle)
    await page.waitForSelector(row(busyChild))
    await page.click(toggle)
    await page.waitForFunction(selector => !document.querySelector(selector), {}, row(busyChild))
    await page.evaluate(() => { window.__late = false })
    await sleep(1000)
    assert.equal(await page.$(row(busyChild)), null)
    await onto(fillers[29], busy)
    await page.waitForSelector(row(busyChild))
    assert.equal(await parentOf(fillers[29]), busy)
    await settled()

    // Under the hint that floats over the list a row is covered and takes no drop.
    await page.setViewport({ width: 1280, height: 700 })
    await page.$eval(LIST, list => { list.scrollTop = 600 })
    const HINT = '[data-session-question-hint]'
    await page.waitForSelector(HINT, { visible: true })
    const place = () => page.evaluate((list, hint) => {
      const button = document.querySelector(hint).getBoundingClientRect(), middle = button.top + button.height / 2
      const rows = [...document.querySelectorAll(`${list} [data-session-id^="filler-"]`)]
      const index = rows.findIndex(item => item.getBoundingClientRect().bottom > middle)
      const box = rows[index].getBoundingClientRect(), next = rows[index + 1].getBoundingClientRect()
      return { off: box.top + box.height / 2 - middle, covered: rows[index].dataset.sessionId, dragged: rows[index + 1].dataset.sessionId, x: button.left + button.width / 2, y: middle, from: next.top + 0.8 }
    }, LIST, HINT)
    let at = await place()
    for (let tries = 0; tries < 5 && Math.abs(at.off) > 0.6; tries++) {
      await page.$eval(LIST, (list, off) => { list.scrollTop += off }, at.off)
      await sleep(300)
      at = await place()
    }
    // Less than the travel that makes the list scroll.
    assert.ok(at.from - at.y < 24, JSON.stringify(at))
    await page.mouse.move(at.x - 10, at.from)
    await page.mouse.down()
    await page.mouse.move(at.x, at.from, { steps: 3 })
    await page.waitForSelector('[data-session-drag-overlay]')
    await page.mouse.move(at.x, at.y, { steps: 4 })
    await sleep(300)
    assert.ok(Math.abs((await place()).off) < 1.5, 'the list stays, so the same row is under the pointer')
    assert.equal(await childHint(at.covered), false)
    const moves = []
    page.on('request', request => { if (/\/move$/.test(request.url())) moves.push(request.url()) })
    await page.mouse.up()
    await settled()
    assert.deepEqual([moves, await parentOf(at.dragged)], [[], null])
    assert.equal(dialogs.length, 1)
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await new Promise(done => model.close(done))
  }
})

// A hand that slips while it clicks starts a drag, which still counts as the click: within the row,
// or near the press wherever it ends. The composer has the focus first, as when one leaves a draft.
test('a click whose pointer slips opens the row it began on', { timeout: 180_000 }, async () => {
  const fixture = await createHostFixture('session-click-slip')
  try {
    await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9\n    models: [wire]\n')
    await fixture.start()
    const { create, parentOf } = sessionsOf(fixture)
    for (let index = 0; index < 20; index++) await create(`filler-${index}`)
    const names = []
    for (let index = 0; index < 10; index++) names.push(await create(`row-${index}`))
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 800 })
    await page.waitForSelector(row(names[0]))
    const rest = id => restingBox(page, row(id))
    const moves = []
    page.on('request', request => { if (/\/move$/.test(request.url())) moves.push(request.url()) })
    const current = () => page.evaluate(() => document.querySelector('[data-session-current]')?.dataset.sessionId ?? null)
    const opens = id => page.waitForFunction(id => document.querySelector('[data-session-current]')?.dataset.sessionId === id, { timeout: 5000 }, id)
      .catch(async () => { throw new Error(`${id} isn't open, but ${await current()}`) })
    const tabs = () => page.evaluate(key => Object.values(JSON.parse(localStorage.getItem(key)).state.tabsById).map(tab => `${tab.sessionId}${tab.preview ? ' preview' : ''}`), ['foxwarm', 'workbench', 'state', 'v4'].join('_'))
    const overlay = () => page.waitForSelector('[data-session-drag-overlay]', { timeout: 5000 })
    // Presses at a share of the row's width and some pixels above its bottom, then follows a path from there.
    const press = async (id, { above, clickCount = 1 } = {}) => {
      const at = await rest(id), x = at.left + at.width * 0.4, y = above ? at.bottom - above : at.top + at.height / 2
      await page.mouse.move(x, y)
      assert.deepEqual(await rest(id), at, 'the row stays under the pointer')
      await page.mouse.down({ clickCount })
      return { ...at, move: (dx, dy, steps = 3) => page.mouse.move(x + dx, y + dy, { steps }) }
    }
    // Frames in which the dragged card still shows after the release.
    const release = async (clickCount = 1) => {
      await page.evaluate(() => {
        window.__frames = new Promise(done => window.addEventListener('pointerup', () => {
          let shown = 0, left = 12
          const frame = () => { if (document.querySelector('[data-session-drag-overlay]')) shown++; if (--left) requestAnimationFrame(frame); else done(shown) }
          requestAnimationFrame(frame)
        }, { once: true, capture: true }))
      })
      await page.mouse.up({ clickCount })
      const shown = await page.evaluate(() => window.__frames)
      assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-fw-dragging')), false)
      return shown
    }
    const write = async text => {
      await page.click('.cm-content')
      if (text) await page.keyboard.type(text)
      assert.equal(await page.evaluate(() => !!document.activeElement.closest('.cm-editor')), true)
    }
    const focused = () => page.evaluate(() => document.activeElement.closest('[data-session-id]')?.dataset.sessionId ?? document.activeElement.className)
    // A plain click, to compare with.
    await page.click(row(names[0]))
    await opens(names[0])
    const plain = { tabs: await tabs(), focused: await focused() }
    assert.deepEqual(plain, { tabs: [`${names[0]} preview`], focused: names[0] })

    // A little, and far along the row: from an empty composer, from a draft and from selected text.
    for (const [index, text, path] of [[1, '', [[8, 0]]], [2, 'a draft', [[6, -6]]], [3, 'more words', [[90, 3], [-40, 0]]]]) {
      await page.waitForSelector(`[data-chat-session-id="${await current()}"] .cm-content`)
      await write(text)
      if (index === 3) { await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control') }
      const at = await press(names[index])
      for (const [dx, dy] of path) await at.move(dx, dy)
      await overlay()
      const shown = await release()
      await opens(names[index])
      assert.ok(shown <= 1, `the card stays for ${shown} frames`)
      assert.deepEqual([await tabs(), await focused()], [[`${names[index]} preview`], names[index]])
    }

    // Onto the next row, which would take the Session as a child.
    const next = async id => page.evaluate((list, id) => { const rows = [...document.querySelectorAll(`${list} [data-session-id]`)].map(item => item.dataset.sessionId); return rows[rows.indexOf(id) + 1] }, LIST, id)
    const below = await next(names[4])
    let at = await press(names[4], { above: 1 })
    await at.move(0, 15)
    await overlay()
    await page.waitForFunction(selector => document.querySelector(selector).textContent.includes('Assign as child'), { timeout: 5000 }, row(below))
    assert.ok(await release() <= 1)
    await opens(names[4])
    assert.deepEqual([moves, await parentOf(names[4])], [[], null])

    // Too short for a drag, but across the edge: the browser gives that click to neither row.
    await page.evaluate(() => { window.__clicks = 0; window.addEventListener('click', () => { window.__clicks++ }) })
    const clicks = () => page.evaluate(() => { const count = window.__clicks; window.__clicks = 0; return count })
    for (const [id, dy] of [[names[5], 5], [names[4], 6]]) {
      at = await press(id, { above: 1 })
      await at.move(0, dy)
      await page.mouse.up()
      await opens(id)
      await rest(id)
      assert.deepEqual([await clicks(), await tabs(), moves], [0, [`${id} preview`], []], `across the edge by ${dy} px`)
    }
    // Across it and back is a plain click, once.
    at = await press(names[5], { above: 1 })
    await at.move(0, 5)
    await at.move(0, -2)
    await page.mouse.up()
    await opens(names[5])
    assert.equal(await clicks(), 1)
    await page.click(row(names[4]))
    await opens(names[4])

    // Further away and back, or cancelled: nothing opens.
    at = await press(names[5])
    await at.move(0, at.height * 1.5)
    await overlay()
    await at.move(0, 0)
    await release()
    await rest(names[5])
    assert.equal(await current(), names[4], 'left its row')
    // Released at once, and after the card has gone.
    for (const late of [false, true]) {
      at = await press(names[5])
      await at.move(9, 0)
      await overlay()
      await page.keyboard.press('Escape')
      if (late) await rest(names[5])
      await page.mouse.up()
      await rest(names[5])
      assert.equal(await current(), names[4], 'cancelled')
    }
    assert.deepEqual(await tabs(), [`${names[4]} preview`])

    // A double-click keeps the tab, whichever of its clicks slips.
    at = await press(names[6])
    await page.mouse.up()
    at = await press(names[6], { clickCount: 2 })
    await at.move(9, 0)
    await overlay()
    await release(2)
    await until(async () => (await tabs()).includes(names[6]), 'kept, the second click slipped')
    at = await press(names[7], { above: 1 })
    await page.mouse.up()
    at = await press(names[7], { above: 1, clickCount: 2 })
    await at.move(0, 15)
    await overlay()
    await release(2)
    await until(async () => (await tabs()).includes(names[7]), 'kept, the second click ended on the next row')
    at = await press(names[8])
    await at.move(9, 0)
    await overlay()
    await at.move(0, 0)
    await release()
    at = await press(names[8], { clickCount: 2 })
    await page.mouse.up({ clickCount: 2 })
    await until(async () => (await tabs()).includes(names[8]), 'kept, the first click slipped')
    await opens(names[8])
    at = await press(names[9], { above: 1 })
    await page.mouse.up()
    at = await press(names[9], { above: 1, clickCount: 2 })
    await at.move(0, 5)
    await page.mouse.up({ clickCount: 2 })
    await until(async () => (await tabs()).includes(names[9]), 'kept, the second click ended just across the edge')
    assert.deepEqual(moves, [])
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

// A frame takes the pointer events over it, so a release there once left the card following the
// pointer, and the next click moved the Session. The preview is a real one, published by the model.
test('a drag ends where the button is released, also over a running preview', { timeout: 180_000 }, async () => {
  const example = resolve('skills/react-artifacts/examples/sorting.json')
  const model = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const output = raw.includes('function_call_output')
      ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The example is ready.' }] }]
      : [{ type: 'function_call', call_id: 'publish', name: 'ctl', arguments: JSON.stringify({ command: 'artifact publish @file', values: { file: example } }) }]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output, usage: { input_tokens: 40, output_tokens: 4 } } }) + '\n\n')
  })
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  const fixture = await createHostFixture('session-drag-frame')
  try {
    await writeFile(fixture.modelPath, `default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:${model.address().port}\n    models: [wire]\n`)
    await fixture.start()
    const { api, route, create, parentOf } = sessionsOf(fixture)
    const [viewer, second, third] = [await create('viewer'), await create('second'), await create('third')]
    await api('POST', route(viewer) + '/message', { text: 'Create the example.' })
    await until(async () => { const { session, messages } = await api('GET', route(viewer) + '/history'); return !session.busy && JSON.stringify(messages).includes('The example is ready.') }, 'the preview', 60_000)

    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 800 })
    const { lift } = dragging(page)
    const rest = id => restingBox(page, row(id))
    const moves = []
    page.on('request', request => { if (/\/move$/.test(request.url())) moves.push(request.postData()) })
    const FRAME = 'iframe.artifact-sandbox'
    const current = () => page.evaluate(() => document.querySelector('[data-session-current]')?.dataset.sessionId ?? null)
    const open = async id => { await rest(id); await page.click(row(id)); await until(async () => await current() === id, `${id} open`) }
    const dragged = () => page.evaluate(() => document.documentElement.hasAttribute('data-fw-dragging'))
    const unmoved = async label => assert.deepEqual([moves, await parentOf(second), await parentOf(third), await parentOf(viewer)], [[], null, null, null], label)
    // Whether the page or the preview has the pointer can take a moment to change. Both count what they
    // get, and the button is released only once the pointer has reached the right one.
    const count = target => target.evaluate(() => {
      if (window.__pointer) return
      window.__pointer = { pointermove: 0, pointerup: 0 }
      for (const type of Object.keys(window.__pointer)) window.addEventListener(type, () => { window.__pointer[type]++ }, true)
    })
    let inPreview = []
    const got = async (targets, type) => (await Promise.all(targets.map(target => target.evaluate(type => window.__pointer[type], type)))).reduce((sum, value) => sum + value, 0)
    const reaches = async (targets, { x, y }, label) => {
      const before = await got(targets, 'pointermove')
      let step = 0
      await until(async () => { await page.mouse.move(x + ++step % 2, y); return await got(targets, 'pointermove') > before }, label)
    }
    // Releases the button over the preview, which gets it in the page's place.
    const releaseInPreview = async at => {
      await reaches(inPreview, at, 'the preview has the pointer')
      const before = [await got([page], 'pointerup'), await got(inPreview, 'pointerup')]
      await page.mouse.up()
      await until(async () => await got(inPreview, 'pointerup') > before[1], 'the preview got the release')
      assert.equal(await got([page], 'pointerup'), before[0], 'the page did not get the release')
    }
    // The middle of the running preview.
    const preview = async () => {
      if (await current() !== viewer) await open(viewer)
      if (!await page.$(FRAME + '[data-ready="true"]')) {
        const run = await page.waitForSelector('.artifact-run-placeholder', { timeout: 30_000 })
        await run.evaluate(element => element.scrollIntoView({ block: 'center' }))
        await run.click()
      }
      const frame = await page.waitForSelector(FRAME + '[data-ready="true"]', { timeout: 30_000 })
      const box = await restingBox(page, FRAME), at = { x: box.left + box.width / 2, y: Math.min(box.top + box.height / 2, 600) }
      assert.equal(await page.evaluate(({ x, y }, selector) => document.elementFromPoint(x, y)?.matches(selector), at, FRAME), true, 'the preview is in view')
      const outer = await frame.contentFrame()
      inPreview = [outer, ...outer.childFrames()]
      await Promise.all([page, ...inPreview].map(count))
      return at
    }

    // Cancelled, then released in the preview: the next press counts, on a button too.
    await page.waitForSelector(row(viewer))
    let at = await preview()
    await rest(third)
    await lift(third)
    await page.mouse.move(at.x, at.y, { steps: 8 })
    await page.keyboard.press('Escape')
    await rest(second)
    await releaseInPreview(at)
    await page.hover(row(second))
    await page.click(`${row(second)} .session-menu-trigger`)
    await page.waitForSelector('[role="menu"]', { timeout: 3000 })
    await page.keyboard.press('Escape')
    await page.waitForSelector('[role="menu"]', { hidden: true })

    // The release gets lost after all: the frame takes it in spite of the page. The card must not be in
    // its way: the page gets what happens over the card, which is under the pointer unless it lags
    // behind. The first movement without the button ends the drag, and nothing is dropped.
    at = await preview()
    const target = await rest(second)
    await lift(third)
    await page.$eval('[data-session-drag-overlay]', card => card.parentElement.style.setProperty('pointer-events', 'none'))
    await page.$eval(FRAME, frame => frame.style.setProperty('pointer-events', 'auto', 'important'))
    await page.mouse.move(at.x, at.y, { steps: 8 })
    await releaseInPreview(at)
    assert.equal(await dragged(), true, 'the drag goes on until the pointer moves')
    await page.mouse.move(target.left + target.width + 60, target.top + target.height / 2)
    await page.mouse.move(target.left + target.width / 2, target.top + target.height / 2, { steps: 5 })
    await page.waitForFunction(() => !document.querySelector('[data-session-drag-overlay]') && !document.documentElement.hasAttribute('data-fw-dragging'), { timeout: 3000 })
    assert.equal(await current(), viewer, 'nothing dropped')
    await open(second)
    await rest(second)
    await unmoved('after a lost release')

    // Ordinarily the page gets it: the Session opens in the pane, and the next click is a click.
    at = await preview()
    await lift(third)
    await page.mouse.move(at.x, at.y, { steps: 8 })
    await reaches([page], at, 'the page has the pointer over the preview')
    await page.mouse.up()
    await until(async () => await current() === third, 'dropped into the pane')
    await rest(second)
    assert.equal(await dragged(), false)
    await open(second)
    await rest(second)
    await unmoved('after a release over the preview')
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
    await new Promise(done => model.close(done))
  }
})
