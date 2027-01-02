import test from 'node:test'
import assert from 'node:assert/strict'
import { LAST, LIMIT, SCROLLER, row, pause, loaded, atBottom, place, open, scroll, bottomButton, shown, follows } from './chatLoadedRowsFixture.mjs'

for (const action of ['focus', 'selection']) test(`offscreen ${action} does not pin every page between the reader and the tail`, async () => {
  const page = await open()
  const active = await page.evaluate(action => {
    const timeline = document.querySelector('[data-chat-timeline]')
    if (action === 'focus') {
      const button = [...timeline.querySelectorAll('button')].reverse().find(e => !e.disabled && e.getClientRects().length)
      button.focus({ preventScroll: true })
      return document.activeElement === button
    }
    const text = [...timeline.querySelectorAll('[data-chat-message-anchor-key]')].at(-1)
    window.getSelection().selectAllChildren(text)
    return !window.getSelection().isCollapsed
  }, action)
  assert.ok(active)
  await scroll(page, -900, at => at.seq < LAST - 200)
  const mounted = await page.$$eval('[data-chat-message-anchor-key^="seq-local-"]', rows => rows.length)
  assert.ok(mounted <= LIMIT, `${mounted} mounted rows`)
  assert.ok((await loaded(page)).count <= LIMIT)
  await page.close()
})

test('reading far up and back keeps a bounded part, while new messages arrive', async () => {
  const page = await open()
  let most = 0
  for (const target of [1900, 1000, 400]) {
    await scroll(page, -700, at => at.seq <= target)
    const now = await loaded(page)
    assert.ok(now.whole, 'the loaded messages have no gap')
    most = Math.max(most, now.count)
  }
  const up = await loaded(page)
  assert.ok(up.count <= LIMIT && up.last < LAST, JSON.stringify(up))
  assert.ok(most <= 2 * LIMIT, `${most} display rows were loaded`)
  await pause(400)
  const before = await place(page), held = await loaded(page)
  await page.evaluate(() => window.commit(150))
  // Reconnecting after missed messages reads the current context, not the pages in between.
  await page.evaluate(() => { const socket = window.socket; socket.readyState = 3; window.commit(5); socket.onclose?.({}) })
  await page.waitForFunction(() => window.socket.readyState === 1, { timeout: 15000 })
  await pause(1000)
  assert.deepEqual(await place(page), before, 'the reader stays')
  assert.deepEqual(await loaded(page), held)
  await scroll(page, 700, at => at.seq > LAST + 100)
  await page.waitForSelector(row(LAST + 155))
  for (let step = 0; step < 10; step += 1) { await page.mouse.wheel({ deltaY: 700 }); await pause(40) }
  await atBottom(page)
  // Back at the end, the timeline follows again. The next message drops what a scroll without a
  // pause kept above.
  await page.evaluate(() => window.commit(1))
  await page.waitForSelector(row(LAST + 156))
  await atBottom(page)
  const down = await loaded(page)
  assert.ok(down.whole && down.count <= LIMIT && down.last === LAST + 156, JSON.stringify(down))
  await page.close()
})

for (const growth of ['oversized last page', 'late image']) test(`the beginning stays reachable when the ${growth} consumes the entire reserve`, async () => {
  const page = await open('/?two-pages', true)
  if (growth === 'oversized last page') await page.addStyleTag({ content: `${row(1)} { min-height: 140000px }` })
  await page.$eval(SCROLLER, s => {
    const touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY: y }] }))
    touch('touchstart', 100)
    touch('touchmove', 200)
    s.scrollTop = parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 100
  })
  await page.waitForSelector(row(1))
  if (growth === 'late image') {
    // Reach the real beginning and let it discard the positive reserve first.
    await page.$eval(SCROLLER, s => {
      s.scrollTop = parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 320
      s.dispatchEvent(new Event('touchend', { bubbles: true }))
    })
    await page.waitForFunction(() => document.querySelector('.foxwarm-chat-messages').scrollTop < 330)
    await page.$eval(SCROLLER, s => {
      s.dispatchEvent(Object.assign(new Event('touchstart', { bubbles: true }), { touches: [{ clientY: 150 }] }))
      s.scrollTop = 1800
    })
    await pause(100)
    await page.$eval(row(1), e => { e.style.minHeight = '3000px' })
  }
  await page.waitForFunction(() => parseFloat(getComputedStyle(document.querySelector('.foxwarm-chat-messages-content')).marginTop) < -900, { timeout: 2500 })
  const reading = await place(page)
  await page.$eval(SCROLLER, s => s.dispatchEvent(new Event('touchend', { bubbles: true })))
  await page.waitForFunction(() => !document.querySelector('.foxwarm-chat-messages-content').style.marginTop, { timeout: 2500 })
  assert.deepEqual(await place(page), reading)
  await page.$eval(SCROLLER, s => { s.scrollTop = 0 })
  const top = await place(page)
  assert.ok(top.seq === 1 && top.top >= -1 && top.top < 200, JSON.stringify(top))
  await page.close()
})

test('following a growing short conversation creates its first reserve only after touch settles', async () => {
  const page = await open('/?short', true)
  await page.$eval(SCROLLER, s => {
    s.dispatchEvent(Object.assign(new Event('touchstart', { bubbles: true }), { touches: [{ clientY: 300 }] }))
    return window.commit(24)
  })
  await page.waitForSelector(row(28))
  await pause(350)
  const origin = () => page.$eval('.foxwarm-chat-messages-content', e => parseFloat(getComputedStyle(e).paddingTop))
  assert.equal(await origin(), 0, 'the growing tail did not rebase under the finger')
  await atBottom(page)
  await page.$eval(SCROLLER, s => s.dispatchEvent(new Event('touchend', { bubbles: true })))
  await page.waitForFunction(() => parseFloat(document.querySelector('.foxwarm-chat-messages-content').style.paddingTop) > 0, { timeout: 4000 })
  await atBottom(page)
  assert.equal(await page.$(bottomButton), null)
  await page.close()
})

for (const event of ['touchend', 'touchcancel']) test(`${event} on a detached touch target unblocks calibration`, async () => {
  const page = await open('/?two-pages', true)
  await page.$eval(SCROLLER, s => {
    const target = window.touchTarget = s.querySelector('[data-chat-message-anchor-key]').appendChild(document.createElement('span'))
    const touch = (type, y) => target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY: y }] }))
    touch('touchstart', 100)
    touch('touchmove', 200)
    s.scrollTop = parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 50
    target.remove()
  })
  await page.waitForSelector(row(1))
  await page.$eval(SCROLLER, s => { s.scrollTop = parseFloat(s.querySelector('.foxwarm-chat-messages-content').style.paddingTop) + 300 })
  await pause(350)
  assert.ok(await page.$eval(SCROLLER, s => s.scrollTop > 300))
  await page.evaluate(type => window.touchTarget.dispatchEvent(new Event(type, { bubbles: true })), event)
  await page.waitForFunction(() => Math.abs(document.querySelector('.foxwarm-chat-messages').scrollTop - 300) <= 1, { timeout: 4000 })
  await page.close()
})

test('calibrating the beginning preserves the exact row offset after fractional growth', async () => {
  const page = await open('/?two-pages', true)
  await page.$eval(SCROLLER, s => {
    for (const [type, clientY] of [['touchstart', 100], ['touchmove', 200]]) {
      s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY }] }))
    }
    s.scrollTop = parseFloat(s.querySelector('.foxwarm-chat-messages-content').style.paddingTop) + 50
  })
  await page.waitForSelector(row(1))
  const before = await page.$eval(SCROLLER, async s => {
    const frame = () => new Promise(requestAnimationFrame)
    s.scrollTop = parseFloat(s.querySelector('.foxwarm-chat-messages-content').style.paddingTop) + 300
    await frame()
    s.querySelector('.foxwarm-chat-timeline').style.paddingTop = '7.375px'
    await frame()
    await frame()
    const y = s.querySelector('[data-chat-message-anchor-key]').getBoundingClientRect().top
    s.dispatchEvent(new Event('touchend', { bubbles: true }))
    return y
  })
  await page.waitForFunction(() => document.querySelector('.foxwarm-chat-messages').scrollTop < 400, { timeout: 4000 })
  assert.equal(await page.$eval(row(1), e => e.getBoundingClientRect().top), before)
  await page.close()
})

test('a held touch and a long frame during momentum both postpone calibration at the beginning', async () => {
  const page = await open('/?two-pages', true)
  await page.$eval(SCROLLER, s => {
    window.touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: y ? [{ clientY: y }] : [] }))
    window.touch('touchstart', 100)
    window.touch('touchmove', 200)
    s.scrollTop = parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 50
  })
  await page.waitForSelector(row(1))
  const motion = await page.$eval(SCROLLER, async s => {
    const frame = () => new Promise(requestAnimationFrame)
    const origin = () => parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop)
    const start = origin()
    s.scrollTop = start + 400
    await new Promise(resolve => setTimeout(resolve, 250))
    const held = origin()
    window.touch('touchend')
    s.scrollTop -= 40
    await frame()
    const until = performance.now() + 250
    while (performance.now() < until) {}
    await frame()
    await frame()
    const stalled = origin()
    s.scrollTop -= 40
    await frame()
    return { start, held, stalled, offset: s.scrollTop - start }
  })
  assert.ok(motion.start > 0)
  assert.equal(motion.held, motion.start)
  assert.equal(motion.stalled, motion.start)
  assert.equal(motion.offset, 320)
  await page.waitForFunction(() => Math.abs(document.querySelector('.foxwarm-chat-messages').scrollTop - 320) <= 1)
  await page.close()
})

test('flinging back to the end after a prepend rejoins without moving the native origin', async () => {
  const page = await open('', true)
  await page.$eval(SCROLLER, s => {
    const touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: y ? [{ clientY: y }] : [] }))
    touch('touchstart', 100)
    touch('touchmove', 200)
    s.scrollTop = parseFloat(getComputedStyle(s.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 100
    touch('touchend')
  })
  await page.waitForSelector(row(LAST - 60))
  const result = await page.$eval(SCROLLER, async s => {
    const touch = (type, y) => s.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: y ? [{ clientY: y }] : [] }))
    const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    const writes = []
    Object.defineProperty(s, 'scrollTop', { get: native.get, set(value) { writes.push(value); native.set.call(s, value) } })
    touch('touchstart', 400)
    touch('touchmove', 200)
    touch('touchend')
    native.set.call(s, s.scrollHeight)
    const end = s.scrollTop
    for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame)
    return { end, position: s.scrollTop, writes }
  })
  assert.deepEqual(result.writes, [])
  assert.equal(result.position, result.end)
  await page.waitForSelector(bottomButton, { hidden: true, timeout: 2500 })
  await page.evaluate(() => window.commit(1))
  await page.waitForSelector(row(LAST + 1))
  await atBottom(page)
  await page.close()
})

test('one pixel of finger reversal at the end does not resume follow', async () => {
  const page = await open('', true)
  await page.$eval(SCROLLER, async s => {
    const touch = y => s.dispatchEvent(Object.assign(new Event(y === 100 ? 'touchstart' : 'touchmove', { bubbles: true }), { touches: [{ clientY: y }] }))
    touch(100)
    touch(110)
    s.scrollTop -= 4
    await new Promise(requestAnimationFrame)
    touch(109)
    s.scrollTop = s.scrollHeight
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
  })
  assert.ok(await page.$(bottomButton))
  await page.$eval(SCROLLER, s => s.dispatchEvent(Object.assign(new Event('touchmove', { bubbles: true }), { touches: [{ clientY: 107 }] })))
  await page.waitForSelector(bottomButton, { hidden: true, timeout: 2500 })
  await page.close()
})

test('passive clamping to the end does not resume follow after an upward gesture', async () => {
  const page = await open()
  await page.mouse.wheel({ deltaY: -320 })
  await page.waitForSelector(bottomButton)
  // Native clamping moves to the end as the content below the reader shrinks.
  await page.$eval(SCROLLER, s => {
    const list = s.querySelector('.foxwarm-chat-timeline')
    list.style.height = `${list.offsetHeight - 500}px`
    list.style.overflow = 'clip'
  })
  await atBottom(page)
  await pause(200)
  assert.ok(await page.$(bottomButton))
  await page.mouse.wheel({ deltaY: 200 })
  await page.waitForSelector(bottomButton, { hidden: true, timeout: 2500 })
  await page.close()
})

test('repeated top navigation and Home land directly on the first loaded row', async () => {
  const page = await open()
  await page.mouse.wheel({ deltaY: -300 })
  const button = '[data-chat-scroll-button="top"]'
  for (const action of ['top', 'top', 'Home']) {
    await page.waitForSelector(button)
    await pause(250)
    const first = (await loaded(page)).first
    if (action === 'Home') {
      await page.mouse.click(500, 400)
      await page.keyboard.press('Home')
    } else await page.click(button)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const top = await page.$eval(row(first), e => e.getBoundingClientRect().top - e.closest('.foxwarm-chat-messages').getBoundingClientRect().top)
    assert.ok(top >= -1 && top < 200, `${action}: row ${first} at ${top}`)
    await page.mouse.move(500, 400)
    await page.mouse.wheel({ deltaY: 600 })
  }
  await page.close()
})

test('switching from Conversation to a compacted source and back keeps the original until the reader moves', async () => {
  const page = await open()
  await page.focus('.foxwarm-turn-rail-focus')
  await page.keyboard.press('Home')
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await shown(page, 21)
  await pause(350)
  const before = await place(page)
  assert.ok(before.seq > 1 && before.seq <= 21, JSON.stringify(before))
  const block = '[data-chat-message-anchor-key="ctx-block-local-1"]'
  for (const view of ['grouped', 'detailed']) {
    await page.evaluate(view => window.show(view), view)
    await page.waitForSelector(block, { timeout: 4000 })
    await pause(350)
    assert.ok(await page.$eval(block, element => {
      const y = element.getBoundingClientRect().top - element.closest('.foxwarm-chat-messages').getBoundingClientRect().top
      return y >= -1 && y < 200
    }))
    if (view === 'detailed') {
      await page.mouse.wheel({ deltaY: 25 })
      await pause(350)
    }
    await page.evaluate(() => window.show('conversation'))
    await shown(page, view === 'grouped' ? before.seq : 1)
    await pause(350)
    const after = await place(page)
    if (view === 'grouped') assert.ok(before.seq === after.seq && Math.abs(before.top - after.top) <= 2, JSON.stringify({ before, after }))
    else assert.equal(after.seq, 1)
  }
  await page.close()
})

test('switching views keeps the same reading line while new messages arrive', async () => {
  const page = await open()
  await scroll(page, -300, at => at.seq <= LAST - 20)
  await pause(400)
  assert.equal(await page.evaluate(() => window.rawReads), 0, 'scrolling Conversation never reads raw history')
  const before = await place(page)
  await page.evaluate(() => window.show('detailed'))
  await pause(300)
  const checkReading = async () => {
    const current = await place(page)
    assert.ok(current.seq === before.seq && Math.abs(current.top - before.top) <= 2, JSON.stringify({ before, current }))
  }
  await checkReading()
  const rawReads = await page.evaluate(() => window.rawReads)
  assert.ok(rawReads > 0, 'Detailed reads the raw messages when entered')
  await page.evaluate(() => window.commit(470))
  await pause(350)
  await checkReading()
  assert.equal(await page.evaluate(() => window.rawReads), rawReads, 'commits reach Detailed without another raw snapshot')
  await page.evaluate(() => window.show('conversation'))
  await pause(500)
  assert.equal(await page.evaluate(() => window.rawReads), rawReads, 'returning to Conversation does not read raw history')
  const after = await place(page)
  assert.ok(after.seq === before.seq && Math.abs(after.top - before.top) <= 2, `${JSON.stringify(before)} became ${JSON.stringify(after)}`)
  await page.click(bottomButton)
  await follows(page, LAST + 470)
  await page.close()
})

test('scrolling down recycles rows above without a late correction', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq <= LAST - 330)
  await pause(400)
  await page.evaluate(() => {
    const scrollBy = Element.prototype.scrollBy
    window.large = 0
    Element.prototype.scrollBy = function (x, y) {
      if (Math.abs(y) > 100) window.large++
      scrollBy.call(this, x, y)
    }
  })
  const mounted = () => page.$$eval('[data-chat-message-anchor-key^="seq-local-"]', rows => rows.length)
  const first = await page.$('[data-chat-message-anchor-key^="seq-local-"]')
  await scroll(page, 500, at => at.seq >= LAST - 60)
  assert.equal(await page.evaluate(() => window.large), 0, 'nothing moves the reader while scrolling')
  const before = await place(page)
  assert.ok(await mounted() <= LIMIT)
  assert.equal(await first.evaluate(element => element.isConnected), false, 'rows beyond the reading buffer were recycled')
  await pause(600)
  const after = await place(page)
  assert.ok(after.seq === before.seq && Math.abs(after.top - before.top) <= 2, `${JSON.stringify(before)} became ${JSON.stringify(after)}`)
  assert.equal(await page.evaluate(() => window.large), 0, 'nothing moves the reader after scrolling')
  assert.ok(await page.$(bottomButton), 'the reader is not taken for one at the end')
  await page.close()
})

test('switching to Detailed right after scrolling down leaves its rows alone, and Conversation settles on return', async () => {
  const page = await open()
  const mounted = () => page.$$eval('[data-chat-message-anchor-key^="seq-local-"]', rows => rows.length)
  await page.evaluate(() => window.show('detailed'))
  await atBottom(page)
  await pause(600)
  assert.ok(await mounted() <= LIMIT, 'the opening Detailed window is bounded')
  const rawReads = await page.evaluate(() => window.rawReads)
  assert.ok(rawReads > 0, 'Detailed reads raw messages')
  await page.evaluate(() => window.show('conversation'))
  await shown(page, LAST)
  await atBottom(page)
  await scroll(page, -700, at => at.seq <= LAST - 330)
  assert.equal(await page.evaluate(() => window.rawReads), rawReads, 'Conversation reuses display pages without reading raw history')
  await pause(400)
  // Switch while the mounted range is advancing.
  const { before } = await page.evaluate(selector => window.kept = (async () => {
    const scroller = document.querySelector(selector), all = () => [...scroller.querySelectorAll('[data-chat-message-anchor-key^="seq-local-"]')]
    const seq = element => Number(element.dataset.chatMessageAnchorKey.split('-').at(-1))
    const first = () => { const { top } = scroller.getBoundingClientRect(), row = all().find(element => element.getBoundingClientRect().bottom > top); return { seq: seq(row), top: Math.round(row.getBoundingClientRect().top - top) } }
    while (first().seq < 2300) {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 200 }))
      scroller.scrollBy(0, 200)
      await new Promise(requestAnimationFrame)
    }
    const state = { before: first() }
    window.show('detailed')
    return state
  })(), SCROLLER)
  await pause(800)
  assert.ok(await mounted() <= LIMIT, 'the restored Detailed window is bounded')
  const restored = await place(page)
  assert.ok(restored.seq === before.seq && Math.abs(restored.top - before.top) <= 2, JSON.stringify({ before, restored }))
  assert.ok(await page.evaluate(() => window.rawReads) > rawReads, 'switching to Detailed reads raw history')
  const detailedRaw = await page.evaluate(() => window.rawReads)
  await page.evaluate(() => window.show('conversation'))
  await pause(800)
  assert.equal(await page.evaluate(() => window.rawReads), detailedRaw, 'returning to Conversation reads only display pages')
  const after = await place(page)
  assert.ok(after.seq === before.seq && Math.abs(after.top - before.top) <= 2, `${JSON.stringify(before)} became ${JSON.stringify(after)}`)
  assert.ok(await mounted() <= LIMIT, 'the mounted range stays bounded')
  await page.close()
})

test('a long task while scrolling down does not move the reading position', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq <= LAST - 330)
  await pause(400)
  const counts = await page.evaluate(selector => window.kept = (async () => {
    const scroller = document.querySelector(selector)
    const step = async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }))
      scroller.scrollBy(0, 100)
      await new Promise(requestAnimationFrame)
    }
    const counts = []
    for (let i = 0; i < 25; i++) await step()
    for (let round = 0; round < 3; round += 1) {
      const before = scroller.scrollTop
      const end = performance.now() + 400
      while (performance.now() < end);
      // Input that waited arrives after the timers that were due.
      await new Promise(done => setTimeout(done, 30))
      await step()
      counts.push(scroller.scrollTop - before)
    }
    return counts
  })(), SCROLLER)
  assert.deepEqual(counts, [100, 100, 100])
  await page.close()
})

for (const [name, back] of [
  ['scrolling', async page => { for (let step = 0; step < 40; step += 1) { await page.mouse.wheel({ deltaY: 100 }); await pause(40) } }],
  ['the bottom button', page => page.click(bottomButton)],
]) test(`returning to the end of folded work by ${name} keeps the view filled`, async () => {
  const page = await open('/?folded')
  for (let step = 0; step < 15; step += 1) { await page.mouse.wheel({ deltaY: -40 }); await pause(40) }
  await pause(400)
  assert.equal((await loaded(page)).last, LAST)
  await back(page)
  await atBottom(page)
  const filled = async label => {
    await pause(400)
    const { height, view } = await page.$eval(SCROLLER, scroller => ({ height: scroller.scrollHeight, view: scroller.clientHeight }))
    assert.ok(height > view + 300, `${label}: ${height}px of rows for a view of ${view}px`)
  }
  await filled('at the end')
  await page.evaluate(() => window.commit(300))
  await shown(page, LAST + 300)
  await atBottom(page)
  await filled('after new messages')
  const { count } = await loaded(page)
  assert.ok(count <= LIMIT, `${count} display rows are loaded`)
  const before = await place(page)
  await page.mouse.wheel({ deltaY: -30 })
  await filled('after scrolling up a little')
  assert.ok((await place(page)).seq <= before.seq)
  await page.close()
})

// Where nothing can scroll no button tells whether the timeline follows: the next messages do.
for (const [query, last, more] of [['/?folded-short', 300, 1000], ['/?short', 4, 100]]) for (const back of [true, false]) test(`${back ? 'a swipe up stops following' : 'a swipe down at the end follows again'} where nothing can scroll (${query.slice(2)})`, async () => {
  const page = await open(query, true), client = await page.createCDPSession()
  const touch = (type, y) => client.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: 180, y, id: 1 }] })
  // Slow and held before the finger lifts, so no momentum follows.
  const swipe = async direction => {
    await touch('touchStart', 300)
    for (let step = 1; step <= 3; step += 1) { await touch('touchMove', 300 + direction * step * 24); await pause(80) }
    await pause(160)
    await touch('touchEnd')
    await pause(360)
  }
  const position = () => page.$eval(SCROLLER, scroller => [scroller.scrollTop, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight])
  await swipe(1)
  const before = await position()
  assert.ok(before[1] <= 1, `the rows added above leave the timeline at its end: ${before}`)
  assert.equal(await page.$(bottomButton), null, 'nothing lies below')
  if (!back) {
    await swipe(-1)
    assert.equal(await page.$(bottomButton), null)
  }
  const reading = await place(page)
  await page.evaluate(count => window.commit(count), more)
  if (back) {
    // On a phone a new reply is offered in the button's place.
    await page.waitForSelector(`${bottomButton}, [data-chat-new-reply] button`, { timeout: 5000 })
    await pause(400)
    assert.deepEqual(await place(page), reading, 'the reader stays')
    assert.ok((await position())[1] > 100, 'the new messages are below')
  } else {
    await shown(page, last + more)
    await atBottom(page)
    assert.notDeepEqual(await place(page), reading, 'the new messages fill more than the view')
    assert.equal(await page.$(bottomButton), null)
  }
  await page.close()
})
