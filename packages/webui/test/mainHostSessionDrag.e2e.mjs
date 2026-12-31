// Dragging Session rows with a real mouse, sampled every frame: neither the rows nor the list's
// scroll position move while a row is dragged out to a pane, whatever part of the list it comes
// from; at the list's top and bottom edges a drag inside the sidebar still scrolls it. A press
// keeps the pointer cursor until the drag starts, a press that moves a few pixels is still a
// click, and a drag that ends or is cancelled over a row never opens it. A drop outside the list
// never lands on a row that is scrolled out of view.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'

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

    // Back to where it started: no click. A press that moves less than a drag needs is one.
    const shown = await current()
    at = await place(children[1], 0.4)
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await page.mouse.move(at.x + 30, at.y, { steps: 4 })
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

// Dropping on the Pinned section changes the real parent, whatever is pinned; and a row's hover
// text is its whole name, only while the row cuts it off.
test('a Session dropped on a pinned one becomes its child', { timeout: 180_000 }, async () => {
  const fixture = await createHostFixture('session-drag-pinned')
  try {
    await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9\n    models: [wire]\n')
    await fixture.start()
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
