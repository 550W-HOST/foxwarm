import test from 'node:test'
import assert from 'node:assert/strict'
import { browser, fixtureUrl, LAST, LIMIT, SCROLLER, row, pause, loaded, atBottom, place, open, scroll, bottomButton, shown, follows } from './chatLoadedRowsFixture.mjs'

test('opening asks for no earlier page, and one scroll step for one', async () => {
  const page = await open()
  const pages = () => page.evaluate(() => window.requests.filter(query => query.includes('before=')).length)
  await pause(1500)
  assert.equal(await pages(), 0)
  // The page is asked for well ahead of the first loaded message.
  for (let step = 0; step < 40 && !await pages(); step += 1) { await page.mouse.wheel({ deltaY: -200 }); await pause(60) }
  assert.equal(await pages(), 1)
  const older = await page.evaluate(() => window.requests.filter(query => query.includes('before=')))
  assert.ok(older[0] && !older[0].includes('tail='), 'an older page does not ask for the tail')
  await pause(1500)
  assert.equal(await pages(), 1, 'a page that arrives does not ask for the next')
  await page.close()
})

test('the turn rail includes new inputs while the reader stays on an earlier page', async () => {
  const page = await open()
  const rail = '.foxwarm-turn-rail-focus'
  const count = await page.$eval(rail, element => Number(/of (\d+)/.exec(element.getAttribute('aria-label'))[1]))
  await page.focus(rail)
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await page.waitForSelector(row(1))
  await pause(300)
  const before = await place(page)
  for (let i = 1; i <= 3; i++) {
    await page.evaluate(() => window.commit(4))
    await page.waitForFunction((selector, n) => document.querySelector(selector)?.getAttribute('aria-label')?.includes(`of ${n}:`), {}, rail, count + i)
    const after = await place(page)
    assert.equal(after.seq, before.seq)
    assert.ok(Math.abs(after.top - before.top) <= 2)
  }
  await page.close()
})

test('following a long run of new messages drops the oldest rows and keeps every turn on the rail', async () => {
  const page = await open()
  const turns = () => page.$eval('.foxwarm-turn-rail-focus', element => element.getAttribute('aria-label')).then(label => Number(/of (\d+)/.exec(label)[1]))
  const start = await turns()
  const reads = await page.evaluate(() => window.tailReads)
  await page.evaluate(() => window.commit(600))
  await page.waitForSelector(row(LAST + 600))
  await atBottom(page)
  assert.equal(await page.evaluate(() => window.tailReads), reads, 'committed messages arrive without another tail read')
  const now = await loaded(page)
  assert.ok(now.whole && now.count <= LIMIT && now.last === LAST + 600, JSON.stringify(now))
  await pause(300)
  assert.equal(await turns(), start + 150)
  await page.close()
})

test('a jump to a dropped message loads it, and the bottom button returns to the latest', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq <= 1100)
  const rail = async key => { await page.focus('.foxwarm-turn-rail-focus'); await page.keyboard.press(key); await page.keyboard.press('Enter') }
  await rail('End')
  await page.waitForSelector(row(LAST - 3))
  await pause(300)
  assert.ok((await loaded(page)).count <= LIMIT)
  await rail('Home')
  await page.waitForSelector(row(1))
  await pause(300)
  assert.ok(Math.abs((await place(page)).seq - 1) <= 1)
  await page.click('button[aria-label="Scroll to bottom"]')
  await page.waitForSelector(row(LAST))
  await atBottom(page)
  assert.equal((await loaded(page)).last, LAST)
  await page.close()
})

for (const [name, back] of [
  ['the bottom button', page => page.click(bottomButton)],
  ['scrolling', async page => { await scroll(page, 1500, at => at.seq >= LAST - 12); for (let step = 0; step < 6; step += 1) { await page.mouse.wheel({ deltaY: 1500 }); await pause(40) } }],
]) test(`an earlier page that arrives after returning to the end by ${name} is dropped`, async () => {
  const page = await open()
  // Keep the end within the 160-row window until the older page lands.
  await scroll(page, -700, at => at.seq <= LAST - 90)
  await page.waitForFunction(() => window.loaded().count > 80, { timeout: 5000 })
  await page.evaluate(() => { window.holdPages = 'before=' })
  for (let step = 0; step < 100 && !await page.evaluate(() => window.held.length); step += 1) { await page.mouse.wheel({ deltaY: -700 }); await pause(40) }
  await back(page)
  await atBottom(page)
  await page.evaluate(() => window.release())
  await pause(300)
  assert.equal((await loaded(page)).last, LAST)
  await follows(page, LAST)
  await page.close()
})

test('a follower that missed more than a page continues at the end after reconnecting', async () => {
  const page = await open()
  await page.evaluate(() => window.reconnect(155))
  await follows(page, LAST + 155)
  assert.ok((await loaded(page)).whole)
  await page.close()
})

test('a registration after the last commit corrects a running HTTP snapshot at the same sequence', async () => {
  const page = await open('/?ending')
  await page.waitForFunction(() => window.loaded().whole && window.clock?.workedMs === 3000 && !window.clock.dynamic, { timeout: 5000 })
  assert.equal(await page.evaluate(() => window.tailReads), 2)
  await page.close()
})

test('a detached reader recovers the previous running edge even past a hundred new rows', async () => {
  const page = await open('/?offline')
  await scroll(page, -300, at => at.seq <= LAST - 20)
  await pause(400)
  const held = await place(page)
  await page.evaluate(() => { window.finish(); return window.reconnect(155) })
  await page.waitForFunction(() => window.loaded().whole && window.clock?.workedMs === 3000 && !window.clock.dynamic, { timeout: 6000 })
  assert.deepEqual(await place(page), held)
  await page.click(bottomButton)
  await follows(page, LAST + 155)
  await page.close()
})

test('a follower who scrolls up while the missed messages load stays there', async () => {
  const page = await open()
  await page.evaluate(() => { window.holdPages = '' })
  await page.evaluate(() => window.reconnect(155))
  await page.waitForFunction(() => window.held.length === 1, { timeout: 15000 })
  await scroll(page, -300, at => at.seq <= LAST - 20)
  await pause(400)
  const before = await place(page)
  await page.evaluate(() => window.release())
  await pause(500)
  const after = await place(page), now = await loaded(page)
  assert.ok(after.seq === before.seq && Math.abs(after.top - before.top) <= 2, `${JSON.stringify(before)} became ${JSON.stringify(after)}`)
  assert.ok(now.whole && now.last === LAST, JSON.stringify(now))
  await page.click(bottomButton)
  await follows(page, LAST + 155)
  await page.close()
})

test('messages arriving while the bottom button loads the end do not stop it', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq <= LAST - 330)
  await page.waitForFunction(seq => window.loaded().last < seq, { timeout: 5000 }, LAST)
  await pause(400)
  await page.evaluate(() => { window.holdPages = '' })
  await page.evaluate(() => window.commit(250))
  await page.click(bottomButton)
  await page.waitForFunction(() => window.held.length >= 1)
  await page.evaluate(() => window.commit(2))
  await page.evaluate(() => window.release())
  await follows(page, LAST + 252)
  await page.close()
})

async function readSecondBatch() {
  const page = await open('/?folded-short')
  await page.$eval('[data-activity-toggle="top"]', toggle => toggle.click())
  const cards = '[data-activity-details] .foxwarm-tool-card'
  await page.waitForFunction(selector => document.querySelectorAll(selector).length === 20, {}, cards)
  await page.$eval('[data-activity-details] > button:last-child', button => button.click())
  await page.waitForFunction(selector => document.querySelectorAll(selector).length === 40, {}, cards)
  // A tall disclosure has both a loading transition and a measured content transition.
  // Wait for its real height before scrolling to the second batch.
  await page.waitForFunction(() => !document.querySelector('[data-activity-expanded=true]').style.height)
  await page.evaluate(selector => { window.reading = document.querySelectorAll(selector)[29]; window.reading.scrollIntoView({ block: 'center' }) }, cards)
  await page.waitForFunction(() => {
    const top = window.reading.getBoundingClientRect().top
    const stable = top === window.lastTop && !window.reading.closest('[data-timeline-activity]').style.height
    window.lastTop = top
    return stable && top > 0 && top < innerHeight
  })
  const y = await page.evaluate(() => window.reading.getBoundingClientRect().top)
  return { page, y }
}

test('an unrelated commit keeps the second batch of an open activity mounted', async () => {
  const { page, y } = await readSecondBatch()
  await page.evaluate(() => window.commit(1))
  await page.waitForFunction(() => window.loaded().last === 301)
  await pause(100)
  assert.equal(await page.evaluate(() => window.disclosures.length), 2)
  assert.equal(await page.evaluate(() => window.reading.isConnected), true)
  assert.ok(Math.abs(await page.evaluate(() => window.reading.getBoundingClientRect().top) - y) <= 2)
  await page.close()
})

test('a disclosure reopens at the step being read after a rewrite or a display switch', async () => {
  const { page, y } = await readSecondBatch()
  for (const flag of ['historyVersion', 'showCommentary']) {
    const reads = await page.evaluate(name => {
      const n = window.disclosures.length
      window.holdDetails = true
      if (name === 'historyVersion') { window.conversation.version++; window.socket.state() }
      else window.show('conversation', { [name]: false })
      return n
    }, flag)
    await page.waitForFunction(n => window.disclosures.length > n, {}, reads)
    assert.ok(await page.evaluate(() => window.reading.isConnected), flag + ' still waiting')
    assert.match(await page.evaluate(() => window.disclosures.at(-1)), /aroundSeq=/)
    await pause(200)
    assert.ok(Math.abs(await page.evaluate(() => window.reading.getBoundingClientRect().top) - y) <= 2)
    await page.evaluate(() => { window.holdDetails = false; window.release() })
    await page.waitForFunction(() => !document.querySelector('[data-activity-details] [aria-busy=true]'))
    await pause(150)
    const top = await page.evaluate(() => window.reading.isConnected ? window.reading.getBoundingClientRect().top : null)
    assert.ok(top !== null && Math.abs(top - y) <= 2, flag + ': ' + y + ' to ' + top)
  }
  await page.close()
})

test('a failed page does not collect new messages aside', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq <= LAST - 60)
  await page.evaluate(() => { window.failPages = true })
  for (let step = 0; step < 100 && !await page.evaluate(() => document.querySelector('[data-continuous-history]').textContent.includes('Retry')); step += 1) { await page.mouse.wheel({ deltaY: -700 }); await pause(40) }
  await page.waitForSelector('[data-continuous-history] button:not(:disabled)')
  const held = await place(page)
  await page.evaluate(() => { window.failPages = false; return window.commit(60) })
  await page.waitForFunction(seq => window.loaded().last === seq, {}, LAST + 60)
  assert.deepEqual(await place(page), held)
  const now = await loaded(page)
  assert.ok(now.whole && now.last === LAST + 60, JSON.stringify(now))
  await page.close()
})

test('a dropped frame triggers a compensating read and holds the loaded rows while pending', async () => {
  const page = await open('/?short')
  const tops = () => page.$$eval('[data-chat-message-anchor-key]', rows => rows.slice(0, 4).map(row => row.getBoundingClientRect().top))
  const initial = await tops()
  await page.evaluate(() => { window.skipPatches = 1; return window.commit(1) })
  assert.equal((await loaded(page)).last, 4, 'the skipped frame is not shown yet')
  await page.evaluate(() => { window.holdPages = ''; return window.commit(1) })
  await page.waitForFunction(() => window.held.length)
  assert.deepEqual(await tops(), initial)
  assert.equal((await loaded(page)).last, 4)
  await page.evaluate(() => window.release())
  await shown(page, 5)
  await shown(page, 6)
  const now = await loaded(page)
  assert.ok(now.whole && now.last === 6, JSON.stringify(now))
  assert.deepEqual(await tops(), initial)
  await page.close()
})

test('an upward scroll at the edge during a refresh still asks for one earlier page', async () => {
  const page = await open()
  const first = (await loaded(page)).first
  // Mount the already loaded rows without asking for another page.
  await page.$eval(SCROLLER, element => { element.scrollTop = 5 })
  await page.waitForSelector(row(first))
  await page.evaluate(() => {
    window.requests.length = 0
    window.holdPages = 'tail=1'
    window.conversation.version++
    window.socket.state()
  })
  await page.waitForFunction(() => window.held.length === 1)
  await page.$eval(SCROLLER, element => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }))
    element.scrollTop = 5
    element.dispatchEvent(new Event('scroll'))
  })
  await pause(200)
  await page.evaluate(() => window.release())
  await page.waitForFunction(seq => window.loaded().first < seq, { timeout: 5000 }, first)
  assert.equal(await page.evaluate(() => window.requests.filter(url => url.includes('before=')).length), 1)
  await page.close()
})

test('a failed gap read retries while the old display remains readable', async () => {
  const page = await open('/?short')
  const reads = await page.evaluate(() => window.tailReads)
  await page.evaluate(() => { window.skipPatches = 1; window.failPages = true; return window.commit(2) })
  await page.waitForFunction(n => window.tailReads > n && document.querySelector('.foxwarm-chat-messages')?.textContent.includes('Retry'), {}, reads)
  assert.equal((await loaded(page)).last, 4)
  await page.evaluate(() => { window.failPages = false })
  await shown(page, 6)
  assert.ok((await loaded(page)).whole)
  await page.close()
})

test('a rewrite or display change reloads the row the reader is looking at', async () => {
  const page = await open()
  await scroll(page, -700, at => at.seq < LAST - 70)
  await pause(400)
  const held = await place(page)
  for (const flag of ['showCommentary', 'showInterAgentMessages', 'showUsageBadge', 'historyVersion']) {
    await page.evaluate(name => {
      window.requests.length = 0
      window.holdPages = 'aroundSeq='
      if (name === 'historyVersion') { window.conversation.version++; window.socket.state() }
      else window.show('conversation', { [name]: false })
    }, flag)
    await page.waitForFunction(() => window.held.length)
    assert.deepEqual(await place(page), held, flag + ': during the read')
    await page.evaluate(() => window.release())
    await pause(150)
    assert.deepEqual(await place(page), held, flag + ': after the read')
  }
  await page.close()
})

test('the turn index is read again after a failed read', async () => {
  const page = await open()
  const reads = () => page.evaluate(() => window.turnReads)
  const start = await reads()
  await page.evaluate(() => { window.failTurns = true })
  await page.evaluate(() => window.commit(110))
  await pause(200)
  assert.equal(await reads(), start + 1)
  await page.evaluate(() => { window.failTurns = false })
  await page.evaluate(() => window.commit(100))
  await pause(200)
  assert.equal(await reads(), start + 2)
  await page.close()
})

test('loading newer messages from the top uses the loaded ones first, however fast the buttons are pressed', async () => {
  const page = await open()
  await page.focus('.foxwarm-turn-rail-focus'); await page.keyboard.press('Home'); await page.keyboard.press('Enter')
  await page.waitForSelector(row(1))
  const newer = '.foxwarm-chat-messages-content > button'
  await page.waitForSelector(newer + ':not(:disabled)')
  const before = await page.evaluate(newer => window.kept = (async () => {
    const frame = () => new Promise(requestAnimationFrame), until = async done => { while (!done()) await frame() }
    // A press on a button in the timeline is a pointer press on the timeline.
    const press = button => {
      for (const type of ['pointerdown', 'pointerup']) button.dispatchEvent(new PointerEvent(type, { bubbles: true }))
      button.click()
    }
    while (window.loaded().last < 301) {
      await until(() => document.querySelector(newer + ':not(:disabled)'))
      const last = window.loaded().last
      press(document.querySelector(newer))
      await until(() => window.loaded().last > last || window.loaded().count > 80)
    }
    // A loaded page below the mounted window needs no server read.
    await until(() => document.querySelector(newer + ':not(:disabled)') && window.loaded().count > 80)
    const returned = document.querySelector('[data-chat-scroll-button="top"]').click()
    await frame(); await frame()
    const count = window.requests.length
    press(document.querySelector(newer))
    return count
  })(), newer)
  await page.waitForSelector(row(210), { timeout: 5000 })
  assert.deepEqual(await page.evaluate(count => window.requests.slice(count), before), [])
  assert.ok((await loaded(page)).last >= 301)
  await page.close()
})

test('folded work shorter than the screen reads back page by page, without running far ahead', async () => {
  const page = await open('/?folded')
  let most = 0, first = LAST
  for (let step = 0; step < 190; step += 1) {
    // Small steps first: they leave time to load much more than is read.
    await page.mouse.wheel({ deltaY: step < 120 ? -5 : -40 })
    await pause(40)
    const at = await place(page)
    most = Math.max(most, await page.evaluate(seq => window.rowIndexForSeq(seq) - window.loaded().firstIndex, at.seq))
    assert.ok(at.seq <= first, `scrolling up went from message ${first} to ${at.seq}`)
    first = at.seq
  }
  const now = await loaded(page)
  assert.ok(now.first < 1100, JSON.stringify(now))
  assert.ok(now.count <= LIMIT, JSON.stringify(now))
  assert.ok(most <= 2 * 40, `${most} display rows were loaded ahead of the reader`)
  const count = await page.evaluate(() => window.requests.length)
  await pause(1000)
  assert.equal(await page.evaluate(() => window.requests.length), count, 'no page is asked for after the reader stops')
  await page.close()
})

test('an earlier page landing at the 160-row budget with new commits keeps the display sequence contiguous', async () => {
  const page = await open()
  const earlier = () => page.evaluate(() => window.requests.filter(query => query.includes('before=')).length)
  for (let expected = 1; expected <= 3; expected += 1) {
    const start = (await loaded(page)).count
    for (let step = 0; step < 60 && await earlier() < expected; step += 1) { await page.mouse.wheel({ deltaY: -700 }); await pause(40) }
    assert.equal(await earlier(), expected, 'an earlier page was asked for')
    await page.waitForFunction(count => window.loaded().count >= count, { timeout: 5000 }, Math.min(LIMIT, start + 40))
  }
  const full = await loaded(page)
  assert.equal(full.count, LIMIT)
  assert.ok(full.whole, JSON.stringify(full))
  await page.evaluate(() => { window.holdPages = 'before=' })
  for (let step = 0; step < 60 && !await page.evaluate(() => window.held.length); step += 1) { await page.mouse.wheel({ deltaY: -300 }); await pause(40) }
  await page.waitForFunction(() => window.held.length === 1, { timeout: 5000 })
  assert.equal(await earlier(), 4, 'the next earlier page is in flight')
  const before = await loaded(page), at = await place(page)
  assert.ok(at.seq > before.first + 3, `the reader is inside the window: ${JSON.stringify(at)} in ${JSON.stringify(before)}`)
  const answers = await page.evaluate(() => window.pageResponses)
  await page.evaluate(() => window.commit(2))
  await page.evaluate(() => window.release())
  await page.waitForFunction(n => window.pageResponses > n, { timeout: 5000 }, answers)
  await pause(150)
  const after = await loaded(page)
  assert.ok(after.whole, JSON.stringify(after))
  assert.ok(after.count <= LIMIT, JSON.stringify(after))
  await page.close()
})

test('a page mounted during touch stays contiguous through commits and refreshes after a rewrite', async () => {
  for (const action of ['commit', 'delete', 'compact', 'options']) {
    const page = await open('', true)
    const result = await page.evaluate(async action => {
      const box = document.querySelector('.foxwarm-chat-messages')
      const first = () => Number(box.querySelector('[data-chat-message-anchor-key^="seq-"]').dataset.chatMessageAnchorKey.split('-').at(-1))
      const before = first(), startKey = window.loaded().first
      let y = 100
      const touch = type => box.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY: ++y }] }))
      touch('touchstart')
      y += 10
      touch('touchmove')
      box.scrollTop = parseFloat(getComputedStyle(box.querySelector('.foxwarm-chat-messages-content')).paddingTop) + 5
      const tick = () => new Promise(resolve => requestAnimationFrame(resolve))
      const keepMoving = setInterval(() => touch('touchmove'), 30)
      try {
        const start = performance.now()
        while (window.loaded().first === startKey && performance.now() - start < 5000) await tick()
        const cached = window.loaded().first
        const reader = [...box.querySelectorAll('[data-chat-message-anchor-key]')].find(e => e.getBoundingClientRect().bottom > box.getBoundingClientRect().top)
        const y = reader.getBoundingClientRect().top
        if (action === 'commit') await window.commit(100)
        else {
          window.holdPages = 'aroundSeq='
          if (action === 'options') window.show('conversation', { showCommentary: false })
          else {
            window.conversation.version++
            if (action === 'delete') window.conversation.rows = window.conversation.rows.filter(r => r.seq !== cached)
            window.socket.state()
          }
        }
        await tick(); await tick()
        return { before, startKey, cached, mounted: first(), page: window.loaded(), held: reader.isConnected && Math.abs(reader.getBoundingClientRect().top - y) < 2 }
      } finally {
        clearInterval(keepMoving)
        box.dispatchEvent(new Event('touchend', { bubbles: true }))
      }
    }, action)
    assert.ok(result.cached < result.startKey, `${action}: fetched before touch settled: ${JSON.stringify(result)}`)
    assert.ok(result.mounted < result.before, action)
    if (action === 'commit') {
      assert.ok(result.page.whole)
      assert.ok(result.held, 'a live suffix kept the reading row in place')
      assert.ok(result.page.count <= LIMIT)
    } else {
      await page.waitForFunction(() => window.held.length > 0)
      // The reader is at the top, so the earlier page is read again next, and may have the row anew.
      await page.evaluate(() => { window.release(); window.holdPages = 'before=' })
      await page.waitForFunction(() => window.loaded().whole && window.loaded().count <= 40)
      assert.equal(await page.$(row(result.cached)), null, `${action}: the old page edge did not survive replacement`)
    }
    await page.close()
  }
})

test('a jump around the last input keeps a reply committed before its delayed response returns', async () => {
  const page = await open()
  const rail = '.foxwarm-turn-rail-focus'
  const count = await page.$eval(rail, element => Number(/of (\d+)/.exec(element.getAttribute('aria-label'))[1]))
  await page.focus(rail)
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await shown(page, 1)
  await page.evaluate(() => window.commit(1))
  await page.waitForFunction((selector, n) => document.querySelector(selector)?.getAttribute('aria-label')?.includes(`of ${n}:`), {}, rail, count + 1)
  await page.evaluate(() => { window.lagPages = 'aroundSeq=' })
  await page.focus('.foxwarm-turn-rail-focus')
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => window.lagging.length === 1, { timeout: 5000 })
  const around = await page.evaluate(() => window.requests.at(-1))
  assert.match(around, /aroundSeq=2401/, 'the jump asks for the last input')
  await page.evaluate(() => window.commit(1))
  await page.evaluate(() => window.releaseLag())
  await shown(page, 2401)
  await shown(page, 2402)
  assert.match(await page.$eval(SCROLLER, element => element.textContent), /Reply at 2402\./)
  await page.close()
})

test('the first page displays its original rows and a patch arriving during its delayed response', async () => {
  const page = await browser.newPage()
  await page.setViewport({ width: 1200, height: 900 })
  await page.goto(fixtureUrl + '/?short#lag=tail%3D1', { waitUntil: 'load' })
  await page.waitForFunction(() => window.lagging.length === 1, { timeout: 5000 })
  await page.evaluate(() => window.commit(1))
  await page.evaluate(() => window.releaseLag())
  await shown(page, 4)
  await shown(page, 5)
  const now = await loaded(page)
  assert.ok(now.whole && now.first === 1 && now.last === 5, JSON.stringify(now))
  assert.equal(await page.evaluate(() => window.requests.length), 1, 'the first response is kept without a second HTTP read')
  assert.equal(await page.evaluate(() => window.rawReads), 0)
  await page.close()
})
