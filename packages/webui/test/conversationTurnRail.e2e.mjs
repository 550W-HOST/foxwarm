import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { startChatFixture } from './chatFixture.mjs'

// The Conversation turn scrollbar in the actual Chat. By default 600 Archive rows alternate
// user and model, so the Session has 300 turns while only the recent rows are loaded and
// mounted; at the fixture height the rail shows a window of nearby turns with caps counting
// the rest. Other cases supply a smaller Archive.

let browser
let fixtureUrl
let fixture

before(async () => {
  fixture = await startChatFixture()
  ;({ browser, fixtureUrl } = fixture)
})

after(() => fixture?.close())

// Active history for the context usage cases: the newest model row carries provider usage
// that the Archive rows lack, and the Agent memory is over its threshold.
const USAGE_ROW_SEQ = 598
const OVER_THRESHOLD_MEMORY = { bytes: 21600, estimatedTokens: 7128, contextFraction: 0.2, thresholdFraction: 0.15, overThreshold: true }

async function openChat({ touch = false, turns = 300, width, height = 760, locale, fullWidth = true, range, pageSize, delayEarlier = false, view, usage = false, delayTurns = false, failTurns = false, waitForRail = !view && !delayTurns && !failTurns } = {}) {
  const page = await browser.newPage()
  await page.setViewport({ width: width ?? (touch ? 390 : 1000), height, hasTouch: touch })
  await page.evaluateOnNewDocument((turns, fullWidth, range, pageSize, delayEarlier, delayTurns, failTurns) => {
    if (pageSize) window.fixtureTurnPageSize = pageSize
    if (delayEarlier) window.fixtureDelayEarlierTurns = true
    if (turns !== 300) window.fixtureArchiveOverride = Array.from({ length: turns * 2 }, (_, index) => ({ role: index % 2 ? 'model' : 'user', parts: [{ text: 'Original narrative ' + (index + 1) + ' ' + 'Readable history. '.repeat(5) }], __meta: { seq: index + 1, timestamp: 1700000000000 + index } }))
    // The latest turn (seq 599 of the default Archive) comes from another Session.
    window.fixtureIncomingTurns = [turns * 2 - 1]
    if (!fullWidth) window.fixtureFullWidth = false
    // Pages share the fixture origin's storage; each starts from its own range.
    if (range) localStorage.setItem('foxwarm.turnRail.range', range)
    else localStorage.removeItem('foxwarm.turnRail.range')
    if (delayTurns) window.fixtureDelayTurns = true
    if (failTurns) window.fixtureFailTurns = true
  }, turns, fullWidth, range, pageSize, delayEarlier, delayTurns, failTurns)
  await page.goto(`${fixtureUrl}?continuous=1${view ? `&view=${view}` : ''}`, { waitUntil: 'load' })
  if (locale) await page.evaluate(locale => window.setFixtureLocale(locale), locale)
  await page.waitForFunction(() => window.fixtureHistoryRequestCount === 1)
  await page.evaluate((rows, usage, usageSeq, memorySize) => {
    const active = window.fixtureArchive.slice(-6).map(message => usage && message.__meta.seq === usageSeq
      ? { ...message, __meta: { ...message.__meta, usage: { inputTokens: 300, cachedTokens: 100, outputTokens: 20 } } }
      : message)
    window.resolveFixtureHistory(0, [{ role: 'model', parts: [{ text: 'Generated summary, not original history' }], __meta: { contextBlock: { id: 1, level: 1, sourceKind: 'message', rawStartSeq: 1, rawEndSeq: rows - 6 } } }, ...active], 1, { latestSeq: rows, ...(usage ? { memorySize } : {}) })
  }, turns * 2, usage, USAGE_ROW_SEQ, OVER_THRESHOLD_MEMORY)
  await page.waitForSelector(`[data-chat-message-anchor-key="seq-local-${turns * 2}"]`)
  if (!waitForRail) return page
  await page.waitForSelector('.foxwarm-turn-rail-tick, .foxwarm-turn-rail-groove')
  await page.waitForFunction(() => document.querySelector('.foxwarm-turn-rail-current')?.getAttribute('data-turn-index') !== null)
  return page
}

/** Drawn turn indices, the current turn, the caps and the first tick's offset. */
const railState = page => page.evaluate(() => {
  const rail = document.querySelector('.foxwarm-turn-rail').getBoundingClientRect()
  const ticks = [...document.querySelectorAll('.foxwarm-turn-rail-tick')]
  const thumb = document.querySelector('.foxwarm-turn-rail-thumb').getBoundingClientRect()
  const cap = name => document.querySelector(`.foxwarm-turn-rail-cap[data-cap="${name}"] .foxwarm-turn-rail-cap-count`)?.textContent ?? null
  return {
    indices: ticks.map(tick => Number(tick.getAttribute('data-turn-index'))),
    tops: ticks.map(tick => tick.getBoundingClientRect().top - rail.top),
    current: Number(document.querySelector('.foxwarm-turn-rail-current')?.getAttribute('data-turn-index') ?? -1),
    earlier: cap('earlier'),
    later: cap('later'),
    groove: !!document.querySelector('.foxwarm-turn-rail-groove'),
    overview: !!document.querySelector('.foxwarm-turn-rail[data-overview]'),
    thumbBottom: thumb.bottom - rail.top,
    railHeight: rail.height,
  }
})

const waitForCurrent = (page, index) => page.waitForFunction(index => document.querySelector('.foxwarm-turn-rail-current')?.getAttribute('data-turn-index') === String(index), { timeout: 5000 }, index)

/** Centre of a drawn turn's tick. */
const turnPoint = async (page, index) => {
  const tick = await page.$(`.foxwarm-turn-rail-tick[data-turn-index="${index}"]`)
  assert.ok(tick, `turn ${index} is drawn`)
  const box = await tick.boundingBox()
  const rail = await (await page.$('.foxwarm-turn-rail')).boundingBox()
  return { x: rail.x + rail.width / 2, y: box.y + box.height / 2 }
}

/** A turn's point while every turn is spread over the track (overview or All turns). */
const fullPoint = async (page, index, count = 300) => {
  const rail = await (await page.$('.foxwarm-turn-rail')).boundingBox()
  return { x: rail.x + rail.width / 2, y: rail.y + 6 + (rail.height - 12) * (index + 0.5) / count }
}

const capPoint = async (page, name) => {
  const box = await (await page.$(`.foxwarm-turn-rail-cap[data-cap="${name}"]`)).boundingBox()
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

const waitForTurnAtTop = (page, seq) => page.waitForFunction(seq => {
  const row = document.querySelector(`[data-chat-message-anchor-key="seq-local-${seq}"]`)
  const offset = row && row.getBoundingClientRect().top - document.querySelector('.foxwarm-chat-messages').getBoundingClientRect().top
  return offset !== null && Math.abs(offset - 8) < 2
}, { timeout: 5000 }, seq)

const contiguous = indices => indices.every((index, position) => position === 0 || index === indices[position - 1] + 1)

test('the rail shows the nearby turns at a readable pitch, counts the rest and replaces the native scrollbar', async () => {
  const page = await openChat()
  const state = await page.evaluate(() => {
    const container = document.querySelector('.foxwarm-chat-messages')
    const shell = document.querySelector('.foxwarm-turn-rail-shell').getBoundingClientRect()
    return {
      nativeScrollbar: getComputedStyle(container).scrollbarWidth,
      shown: container.getAttribute('data-show-system-scrollbar'),
      shellRight: container.getBoundingClientRect().right - shell.right,
      shellWidth: shell.width,
      incoming: document.querySelectorAll('.foxwarm-turn-rail-tick[data-turn-kind="incoming"]').length,
      requests: window.fixtureTurnRequests.length,
      label: document.querySelector('.foxwarm-turn-rail-shell').getAttribute('aria-label'),
      focusLabel: document.querySelector('.foxwarm-turn-rail-focus').getAttribute('aria-label'),
    }
  })
  assert.equal(state.nativeScrollbar, 'none')
  assert.equal(state.shown, 'false')
  assert.ok(Math.abs(state.shellRight) < 0.5, 'rail sits at the right edge of the scroller')
  assert.equal(state.shellWidth, 20)
  assert.equal(state.incoming, 1, 'input from another Session is a hollow tick')
  assert.equal(state.requests, 1)
  assert.equal(state.label, 'Turns')
  assert.match(state.focusLabel, /^Turn 300 of 300, from another session: Original narrative 599/)
  const rail = await railState(page)
  assert.equal(rail.current, 299, 'the latest turn is current while following')
  assert.ok(rail.indices.length >= 60 && rail.indices.length < 300, `a window of nearby turns: ${rail.indices.length}`)
  assert.ok(contiguous(rail.indices) && rail.indices.at(-1) === 299, 'the window ends at the latest turn')
  assert.ok(rail.tops[1] - rail.tops[0] >= 7.9, `ticks keep an 8px pitch: ${rail.tops[1] - rail.tops[0]}`)
  assert.equal(rail.earlier, String(300 - rail.indices.length), 'the top cap counts the earlier turns')
  assert.equal(rail.later, null, 'nothing follows the latest turn')
  assert.ok(rail.thumbBottom > rail.railHeight - 8, 'the thumb reaches the end of the track')

  // Turning the rail off restores the native scrollbar.
  await page.evaluate(() => { localStorage.setItem('foxwarm.turnRail.show', 'false'); window.dispatchEvent(new Event('foxwarm-turn-rail-settings')) })
  await page.waitForFunction(() => !document.querySelector('.foxwarm-turn-rail-shell'))
  assert.equal(await page.$eval('.foxwarm-chat-messages', element => element.getAttribute('data-show-system-scrollbar')), 'true')
  await page.evaluate(() => localStorage.removeItem('foxwarm.turnRail.show'))
  await page.close()
})

test('hover previews a turn and click jumps to a mounted turn, detaching follow', async () => {
  const page = await openChat()
  const point = await turnPoint(page, 291)
  assert.ok(await page.$('[data-chat-message-anchor-key="seq-local-583"]'), 'the turn is mounted before the jump')
  await page.mouse.move(point.x, point.y)
  await page.waitForSelector('.foxwarm-turn-rail-preview')
  const preview = await page.$eval('.foxwarm-turn-rail-preview', element => element.textContent)
  assert.match(preview, /^292 \/ 300/, 'the preview numbers the turn within the whole Session')
  assert.match(preview, /Original narrative 583/)
  await page.mouse.down()
  await page.mouse.up()
  await waitForTurnAtTop(page, 583)
  assert.ok(await page.$('button[aria-label="Scroll to bottom"]'), 'a jump detaches follow')
  await waitForCurrent(page, 291)
  // The bottom control rejoins follow and the latest turn becomes current again.
  await page.click('button[aria-label="Scroll to bottom"]')
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Scroll to bottom"]'))
  await waitForCurrent(page, 299)
  await page.close()
})

test('a cap opens every turn; a far jump loads Archive pages and returns to a window around the turn', async () => {
  const page = await openChat()
  const before = await railState(page)
  const cap = await capPoint(page, 'earlier')
  await page.mouse.move(cap.x, cap.y)
  await page.waitForSelector('[data-cap-preview="earlier"]')
  assert.equal(await page.$eval('[data-cap-preview]', element => element.textContent), `${300 - before.indices.length} earlier turnsShow all turns`)

  // Escape closes the overview without moving.
  await page.mouse.down()
  await page.mouse.up()
  await page.waitForSelector('.foxwarm-turn-rail[data-overview]')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('.foxwarm-turn-rail[data-overview]'))
  assert.deepEqual((await railState(page)).indices, before.indices)

  const archiveBefore = await page.evaluate(() => window.fixtureArchiveRequests.length)
  await page.mouse.click(cap.x, cap.y)
  await page.waitForSelector('.foxwarm-turn-rail[data-overview]')
  const overview = await railState(page)
  assert.ok(overview.groove, 'every turn is shown; 300 turns on this rail are a groove')
  assert.ok(await page.$('.foxwarm-turn-rail-window'), 'the former window is marked')
  const point = await fullPoint(page, 150)
  await page.mouse.move(point.x, point.y)
  assert.match(await page.$eval('.foxwarm-turn-rail-preview', element => element.textContent), /^151 \/ 300/)
  await page.mouse.down()
  await page.mouse.up()
  await waitForTurnAtTop(page, 301)
  const requests = await page.evaluate(count => window.fixtureArchiveRequests.slice(count), archiveBefore)
  assert.ok(requests.some(url => url.includes('beforeSeq=302')) && requests.some(url => url.includes('afterSeq=301')), `two bounded pages around the turn: ${requests.join(', ')}`)
  await waitForCurrent(page, 150)
  const after = await railState(page)
  assert.equal(after.overview, false, 'the jump returns to the window')
  assert.ok(after.indices.includes(150) && after.indices[0] > 100 && after.indices.at(-1) < 200, `centred on the turn: ${after.indices[0]}–${after.indices.at(-1)}`)
  assert.equal(after.earlier, String(after.indices[0]))
  assert.equal(after.later, String(299 - after.indices.at(-1)))
  assert.ok(await page.$('button[aria-label="Scroll to bottom"]'))
  // Returning to the bottom loads the latest page again and follows.
  await page.click('button[aria-label="Scroll to bottom"]')
  await page.waitForSelector('[data-chat-message-anchor-key="seq-local-600"]')
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Scroll to bottom"]'))
  await waitForCurrent(page, 299)
  assert.equal((await railState(page)).indices.at(-1), 299, 'following anchors the window to the end again')
  await page.close()
})

test('pressing a cap and dragging scrubs through every turn in one gesture', async () => {
  const page = await openChat()
  const cap = await capPoint(page, 'earlier')
  await page.mouse.move(cap.x, cap.y)
  await page.mouse.down()
  await page.waitForSelector('.foxwarm-turn-rail[data-overview]')
  const target = await fullPoint(page, 40)
  for (let step = 1; step <= 6; step++) await page.mouse.move(target.x, cap.y + (target.y - cap.y) * step / 6)
  await page.mouse.up()
  await waitForTurnAtTop(page, 81)
  await waitForCurrent(page, 40)
  assert.equal((await railState(page)).overview, false)
  await page.close()
})

test('dragging scrubs turn by turn on a window that holds still until the pointer leaves', async () => {
  const page = await openChat()
  const before = await railState(page)
  const start = await turnPoint(page, 290)
  const end = await turnPoint(page, 280)
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await waitForTurnAtTop(page, 581)
  for (let step = 1; step <= 5; step++) await page.mouse.move(end.x, start.y + (end.y - start.y) * step / 5)
  await waitForTurnAtTop(page, 561)
  // Onto the top edge of the window: the mapping does not shift under the held pointer.
  const edge = await turnPoint(page, before.indices[0])
  for (let step = 1; step <= 5; step++) await page.mouse.move(end.x, end.y + (edge.y - 20 - end.y) * step / 5)
  const held = await railState(page)
  assert.deepEqual(held.indices, before.indices, 'the window holds during the drag')
  assert.deepEqual(held.tops, before.tops)
  await page.mouse.up()
  await waitForCurrent(page, before.indices[0])
  await waitForTurnAtTop(page, before.indices[0] * 2 + 1)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.deepEqual((await railState(page)).indices, before.indices, 'the window holds while the pointer rests on the rail')
  // Leaving the rail lets it follow reading: the current turn was at its edge, so it recentres.
  await page.mouse.move(400, 300)
  await page.waitForFunction(first => Number(document.querySelector('.foxwarm-turn-rail-tick')?.getAttribute('data-turn-index')) < first, {}, before.indices[0])
  const moved = await railState(page)
  const position = moved.indices.indexOf(moved.current)
  assert.ok(position > moved.indices.length * 0.3 && position < moved.indices.length * 0.7, `the current turn is near the middle: ${position} of ${moved.indices.length}`)
  await page.close()
})

test('keyboard moves between turns with one tab stop, the window follows the focus and Enter jumps', async () => {
  const page = await openChat()
  await page.focus('.foxwarm-turn-rail-focus')
  await page.keyboard.press('PageUp')
  await page.keyboard.press('ArrowUp')
  assert.match(await page.$eval('.foxwarm-turn-rail-preview', element => element.textContent), /^289 \/ 300/)
  assert.match(await page.$eval('.foxwarm-turn-rail-focus', element => element.getAttribute('aria-label')), /^Turn 289 of 300: Original narrative 577/)
  await page.keyboard.press('Enter')
  await waitForTurnAtTop(page, 577)
  await waitForCurrent(page, 288)
  await page.keyboard.press('Home')
  assert.match(await page.$eval('.foxwarm-turn-rail-preview', element => element.textContent), /^1 \/ 300/)
  await page.waitForSelector('.foxwarm-turn-rail-tick[data-turn-index="0"]')
  assert.equal((await railState(page)).earlier, null, 'the window moved to the focused first turn')
  await page.keyboard.press('Enter')
  await waitForTurnAtTop(page, 1)
  await page.keyboard.press('End')
  assert.match(await page.$eval('.foxwarm-turn-rail-focus', element => element.getAttribute('aria-label')), /^Turn 300 of 300/)
  await page.waitForSelector('.foxwarm-turn-rail-tick[data-turn-index="299"]')
  await page.close()
})

test('touch shows the rail only while scrolling; a tap jumps and a tapped cap keeps every turn open for a tap', async () => {
  const page = await openChat({ touch: true })
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-turn-rail-shell')).opacity === '0', { timeout: 4000 })
  await page.$eval('.foxwarm-chat-messages', element => { element.scrollTop -= 200 })
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-turn-rail-shell')).opacity === '1')
  const shell = await (await page.$('.foxwarm-turn-rail-shell')).boundingBox()
  const container = await (await page.$('.foxwarm-chat-messages')).boundingBox()
  assert.ok(shell.y + shell.height < container.y + container.height - 40, 'the narrow rail stops above the Composer')
  const rail = await railState(page)
  assert.ok(rail.tops[1] - rail.tops[0] >= 11.9, `coarse pointers get a 12px pitch: ${rail.tops[1] - rail.tops[0]}`)
  const point = await turnPoint(page, 290)
  await page.touchscreen.tap(point.x, point.y)
  await waitForTurnAtTop(page, 581)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-turn-rail-shell')).opacity === '0', { timeout: 4000 })

  await page.$eval('.foxwarm-chat-messages', element => { element.scrollTop -= 100 })
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-turn-rail-shell')).opacity === '1')
  const cap = await capPoint(page, 'earlier')
  await page.touchscreen.tap(cap.x, cap.y)
  await page.waitForSelector('.foxwarm-turn-rail[data-overview]')
  await new Promise(resolve => setTimeout(resolve, 2000))
  assert.equal(await page.$eval('.foxwarm-turn-rail-shell', element => getComputedStyle(element).opacity), '1', 'the overview stays visible')
  const far = await fullPoint(page, 30)
  await page.touchscreen.tap(far.x, far.y)
  await waitForTurnAtTop(page, 61)
  await page.waitForFunction(() => !document.querySelector('.foxwarm-turn-rail[data-overview]'))
  await page.close()
})

test('All turns spreads every turn over the rail, chosen from the rail menu or the session menu', async () => {
  const page = await openChat()
  const shell = await (await page.$('.foxwarm-turn-rail')).boundingBox()
  await page.mouse.click(shell.x + shell.width / 2, shell.y + shell.height / 2, { button: 'right' })
  await page.waitForSelector('[role="menuitemradio"]')
  const items = await page.$$eval('[role="menu"] [role^="menuitem"]', elements => elements.map(element => [element.textContent.trim(), element.getAttribute('aria-checked')]))
  assert.deepEqual(items, [['Nearby turns', 'true'], ['All turns', 'false'], ['Show turn scrollbar', 'true']])
  await page.evaluate(() => [...document.querySelectorAll('[role="menuitemradio"]')].find(element => element.textContent.includes('All turns')).click())
  await page.waitForFunction(() => document.querySelector('.foxwarm-turn-rail-shell')?.getAttribute('data-turn-rail-range') === 'all')
  assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm.turnRail.range')), 'all')
  const all = await railState(page)
  assert.equal(all.earlier, null)
  assert.ok(all.groove, 'closer than 3px, the turns draw one groove')
  const point = await fullPoint(page, 100)
  await page.mouse.move(point.x, point.y)
  assert.match(await page.$eval('.foxwarm-turn-rail-preview', element => element.textContent), /^101 \/ 300/)
  await page.mouse.click(point.x, point.y)
  await waitForTurnAtTop(page, 201)

  // The session menu switch returns to nearby turns.
  await page.evaluate(() => [...document.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === 'Open session options').click())
  await page.waitForSelector('[data-session-ui-settings-menu]')
  const toggle = () => page.evaluate(() => [...document.querySelectorAll('[data-session-ui-settings-menu] button[role="switch"]')].find(button => button.textContent === 'Show all turns')?.getAttribute('aria-checked'))
  assert.equal(await toggle(), 'true')
  await page.evaluate(() => [...document.querySelectorAll('[data-session-ui-settings-menu] button[role="switch"]')].find(button => button.textContent === 'Show all turns').click())
  await page.waitForFunction(() => document.querySelector('.foxwarm-turn-rail-shell')?.getAttribute('data-turn-rail-range') === 'nearby')
  assert.equal(await toggle(), 'false')
  assert.equal(await page.evaluate(() => localStorage.getItem('foxwarm.turnRail.range')), 'nearby')
  await page.evaluate(() => localStorage.removeItem('foxwarm.turnRail.range'))
  await page.close()
})

test('a Session smaller than the window spreads its turns over the whole rail, without caps, in either range', async () => {
  for (const range of ['nearby', 'all']) {
    const page = await openChat({ turns: 30, range })
    const rail = await railState(page)
    assert.deepEqual(rail.indices, Array.from({ length: 30 }, (_, index) => index))
    assert.equal(rail.earlier, null)
    assert.equal(rail.later, null)
    assert.equal(rail.groove, false)
    const pitch = (rail.railHeight - 12) / 30
    rail.tops.forEach((top, index) => assert.ok(Math.abs(top + 1 - (6 + pitch * (index + 0.5))) < 1.5, `turn ${index} at ${top}`))
    assert.equal(rail.current, 29)
    const point = await turnPoint(page, 20)
    await page.mouse.move(point.x, point.y)
    assert.match(await page.$eval('.foxwarm-turn-rail-preview', element => element.textContent), /^21 \/ 30/)
    await page.mouse.click(point.x, point.y)
    await waitForTurnAtTop(page, 41)
    assert.equal((await railState(page)).overview, false)
    assert.deepEqual(await page.evaluate(() => window.fixtureTurnRequests.map(url => new URL(url, location.href).search)), [''], 'one page holds every turn')
    await page.close()
  }
})

test('the floating scroll buttons stay clear of the rail and its caps in every layout', async () => {
  const layouts = [
    { name: 'desktop band', options: {} },
    { name: 'desktop band, zh-CN', options: { locale: 'zh-CN' } },
    { name: 'desktop band, reading width', options: { fullWidth: false } },
    { name: 'narrow fine pointer', options: { width: 600 } },
    { name: 'phone', options: { touch: true } },
  ]
  for (const { name, options } of layouts) {
    const page = await openChat(options)
    // Jump to the middle of the window so both buttons show and both caps exist.
    await page.focus('.foxwarm-turn-rail-focus')
    for (let step = 0; step < 3; step++) await page.keyboard.press('PageUp')
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-chat-scroll-button="bottom"]')
    await page.$eval('.foxwarm-chat-messages', element => { element.scrollTop -= 400 })
    await page.waitForSelector('[data-chat-scroll-button="top"]')
    await page.waitForSelector('.foxwarm-turn-rail-cap[data-cap="earlier"]')
    const geometry = await page.evaluate(() => {
      const rect = element => element.getBoundingClientRect()
      const rail = [document.querySelector('.foxwarm-turn-rail-shell'), ...document.querySelectorAll('.foxwarm-turn-rail-cap, .foxwarm-turn-rail-cap-count')].map(rect)
      return {
        railLeft: Math.min(...rail.map(box => box.left)),
        buttons: [...document.querySelectorAll('[data-chat-scroll-button]')].map(button => ({ name: button.getAttribute('data-chat-scroll-button'), right: rect(button).right })),
      }
    })
    assert.equal(geometry.buttons.length, 2, name)
    for (const button of geometry.buttons) assert.ok(button.right <= geometry.railLeft - 4, `${name}: ${button.name} button ends at ${button.right}, the rail starts at ${geometry.railLeft}`)
    await page.close()
  }
})

const turnRequests = page => page.evaluate(() => window.fixtureTurnRequests.map(url => new URL(url, location.href).search))
const focusLabel = page => page.$eval('.foxwarm-turn-rail-focus', element => element.getAttribute('aria-label'))

test('a long Session loads the latest page; earlier pages load as the window nears the first loaded turn and Home loads the rest', async () => {
  // 300 turns in pages of 150: the latest 150 cover the window with room to spare.
  const page = await openChat({ pageSize: 150, delayEarlier: true })
  const rail = await railState(page)
  assert.deepEqual(await turnRequests(page), [''])
  assert.equal(rail.earlier, `${150 - rail.indices.length}+`, 'the top cap counts a lower bound')
  const cap = await capPoint(page, 'earlier')
  await page.mouse.move(cap.x, cap.y)
  await page.waitForSelector('[data-cap-preview="earlier"]')
  assert.equal(await page.$eval('[data-cap-preview]', element => element.textContent), `${150 - rail.indices.length}+ earlier turnsShow all turns`)
  const point = await turnPoint(page, 140)
  await page.mouse.move(point.x, point.y)
  await page.waitForFunction(() => document.querySelector('.foxwarm-turn-rail-preview')?.textContent.includes('Original narrative 581'))
  assert.doesNotMatch(await page.$eval('.foxwarm-turn-rail-preview', element => element.textContent), /\/ 150|\/ 300/, 'turns are not numbered while earlier ones are unknown')
  await page.mouse.move(400, 300)

  // Keyboard focus moves up; the window follows it toward the first loaded turn and asks
  // for the page before it.
  await page.focus('.foxwarm-turn-rail-focus')
  assert.match(await focusLabel(page), /^Turn from another session: Original narrative 599/)
  for (let step = 0; step < 15 && (await turnRequests(page)).length < 2; step++) {
    await page.keyboard.press('PageUp')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.deepEqual(await turnRequests(page), ['', '?beforeSeq=301'])
  const label = await focusLabel(page)
  const seq = Number(/^Turn: Original narrative (\d+) /.exec(label)?.[1])
  assert.ok(seq >= 301, label)
  await page.evaluate(() => window.fixtureEarlierTurnResolvers.splice(0).forEach(resolve => resolve()))
  // The page is prepended: the focused turn stays the same turn, now numbered.
  await page.waitForFunction(() => document.querySelector('.foxwarm-turn-rail-focus')?.getAttribute('aria-label').startsWith('Turn ') && !document.querySelector('.foxwarm-turn-rail-focus').getAttribute('aria-label').startsWith('Turn:'))
  const index = (seq - 1) / 2
  assert.match(await focusLabel(page), new RegExp(`^Turn ${index + 1} of 300: Original narrative ${seq} `))
  const after = await railState(page)
  assert.equal(after.earlier, after.indices[0] > 0 ? String(after.indices[0]) : null, 'with every turn loaded the cap is exact')
  assert.ok(after.indices.includes(index), `the window still holds the focused turn: ${after.indices[0]}–${after.indices.at(-1)}`)
  await page.keyboard.press('Enter')
  await waitForTurnAtTop(page, seq)
  await waitForCurrent(page, index)
  await page.close()

  // Home loads every earlier page and focuses the Session's first turn.
  const home = await openChat({ pageSize: 120 })
  await home.focus('.foxwarm-turn-rail-focus')
  await home.keyboard.press('Home')
  await home.waitForFunction(() => document.querySelector('.foxwarm-turn-rail-focus')?.getAttribute('aria-label').startsWith('Turn 1 of 300: Original narrative 1 '))
  assert.deepEqual(await turnRequests(home), ['', '?beforeSeq=361&limit=2000'])
  await home.keyboard.press('Enter')
  await waitForTurnAtTop(home, 1)
  await waitForCurrent(home, 0)
  await home.close()
})

test('the overview loads every turn; a jump made before they arrive still lands on its turn', async () => {
  const page = await openChat({ pageSize: 150, delayEarlier: true })
  await page.mouse.click(...Object.values(await capPoint(page, 'earlier')))
  await page.waitForSelector('.foxwarm-turn-rail[data-overview]')
  await page.waitForFunction(() => window.fixtureTurnRequests.length === 2)
  assert.deepEqual(await turnRequests(page), ['', '?beforeSeq=301&limit=2000'])
  // Only the loaded turns are spread over the track while the rest load.
  const point = await fullPoint(page, 30, 150)
  await page.mouse.move(point.x, point.y)
  await page.waitForFunction(() => document.querySelector('.foxwarm-turn-rail-preview')?.textContent.includes('Original narrative 361'))
  await page.mouse.down()
  await page.mouse.up()
  await page.evaluate(() => window.fixtureEarlierTurnResolvers.splice(0).forEach(resolve => resolve()))
  await waitForTurnAtTop(page, 361)
  await waitForCurrent(page, 180)
  const after = await railState(page)
  assert.equal(after.overview, false)
  assert.ok(after.indices.includes(180) && after.indices[0] > 120 && after.indices.at(-1) < 240, `centred on the turn: ${after.indices[0]}–${after.indices.at(-1)}`)
  assert.equal(after.earlier, String(after.indices[0]))

  // With every turn loaded, the overview numbers them and a jump lands exactly.
  await page.mouse.click(...Object.values(await capPoint(page, 'earlier')))
  await page.waitForSelector('.foxwarm-turn-rail[data-overview]')
  const far = await fullPoint(page, 40)
  await page.mouse.move(far.x, far.y)
  assert.match(await page.$eval('.foxwarm-turn-rail-preview', element => element.textContent), /^41 \/ 300/)
  await page.mouse.down()
  await page.mouse.up()
  await waitForTurnAtTop(page, 81)
  await waitForCurrent(page, 40)
  assert.equal((await turnRequests(page)).length, 2, 'nothing more to load')
  await page.close()
})

test('All turns loads every earlier page and spreads every turn over the rail', async () => {
  const page = await openChat({ pageSize: 150, range: 'all' })
  await page.waitForFunction(() => window.fixtureTurnRequests.length === 2)
  assert.deepEqual(await turnRequests(page), ['', '?beforeSeq=301&limit=2000'])
  const point = await fullPoint(page, 100)
  await page.waitForFunction(() => document.querySelector('.foxwarm-turn-rail-focus')?.getAttribute('aria-label').startsWith('Turn 300 of 300'))
  await page.mouse.move(point.x, point.y)
  assert.match(await page.$eval('.foxwarm-turn-rail-preview', element => element.textContent), /^101 \/ 300/)
  await page.mouse.click(point.x, point.y)
  await waitForTurnAtTop(page, 201)
  await waitForCurrent(page, 100)
  await page.close()
})

/** The usage label, its legend and whether the legend is open. */
const usageLabel = page => page.evaluate(() => {
  const button = document.querySelector('.foxwarm-context-scrollbar-info-button')
  if (!button) return null
  const tooltip = button.parentElement.querySelector('.foxwarm-context-scrollbar-tooltip')
  return {
    name: button.getAttribute('aria-label'),
    text: button.textContent,
    usage: button.getAttribute('data-context-usage'),
    warning: button.getAttribute('data-memory-warning'),
    color: getComputedStyle(button).color,
    legend: tooltip.textContent,
    rows: [...tooltip.querySelectorAll('.foxwarm-context-scrollbar-legend-row')].map(row => row.textContent),
    open: getComputedStyle(tooltip).display !== 'none',
  }
})

const box = (page, selector) => page.$eval(selector, element => { const { left, top, right, bottom, width, height } = element.getBoundingClientRect(); return { left, top, right, bottom, width, height } })
const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

test('Conversation shows the context usage label below the turn scrollbar, with the legend Detailed shows for the Session', async () => {
  const detailed = await openChat({ view: 'detailed', usage: true })
  await detailed.waitForSelector('.foxwarm-context-scrollbar-shell .foxwarm-context-scrollbar-info-button')
  const expected = await usageLabel(detailed)
  const detailedButton = await box(detailed, '.foxwarm-context-scrollbar-info-button')
  await detailed.close()
  assert.equal(expected.usage, 'measured')
  assert.match(expected.name, /^Context usage \d+%, show details$/)
  assert.equal(expected.warning, 'true')
  assert.match(expected.legend, /system prompt snapshot0\.\dK \([1-9]\d*%\)/, 'the persistent snapshot counts toward the context')

  const page = await openChat({ usage: true })
  await page.waitForSelector('.foxwarm-context-usage-slot .foxwarm-context-scrollbar-info-button')
  const label = await usageLabel(page)
  assert.deepEqual({ ...label, open: false }, { ...expected, open: false }, 'the same usage, warning colour and legend as Detailed, from active history rather than the loaded Archive rows')
  assert.equal(label.open, false)
  assert.equal(await page.$$eval('[role="scrollbar"]', elements => elements.length), 0, 'no context overview is mounted')

  // Hover and keyboard focus open the legend; pressing the label never navigates.
  const slot = await box(page, '.foxwarm-context-usage-slot')
  const button = await box(page, '.foxwarm-context-usage-slot .foxwarm-context-scrollbar-info-button')
  await page.mouse.move(button.left + button.width / 2, button.top + button.height / 2)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-context-usage-slot .foxwarm-context-scrollbar-tooltip')).display !== 'none')
  const scrollTop = await page.$eval('.foxwarm-chat-messages', element => element.scrollTop)
  await page.mouse.down()
  assert.equal(await page.$('.foxwarm-turn-rail-shell[data-turn-rail-pressed]'), null, 'the press does not reach the rail')
  await page.mouse.up()
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(await page.$eval('.foxwarm-chat-messages', element => element.scrollTop), scrollTop)
  assert.equal(await page.$('[data-chat-scroll-button="bottom"]'), null, 'follow stays attached')
  await page.mouse.move(400, 300)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-context-usage-slot .foxwarm-context-scrollbar-tooltip')).display === 'none')
  await page.focus('.foxwarm-context-usage-slot .foxwarm-context-scrollbar-info-button')
  assert.equal((await usageLabel(page)).open, true, 'keyboard focus opens the legend')

  if (process.env.FOXWARM_E2E_SCREENSHOT_DIR) {
    await mkdir(process.env.FOXWARM_E2E_SCREENSHOT_DIR, { recursive: true })
    for (const mode of ['light', 'dark']) {
      await page.evaluate(mode => window.initializeFixtureTheme(mode), mode)
      await page.mouse.move(button.left + button.width / 2, button.top + button.height / 2)
      await new Promise(resolve => setTimeout(resolve, 150))
      await page.screenshot({ path: `${process.env.FOXWARM_E2E_SCREENSHOT_DIR}/conversation-context-usage-${mode}.png` })
    }
  }

  // The label takes the bottom of the column; the rail ends above it.
  const container = await box(page, '.foxwarm-chat-messages')
  const shell = await box(page, '.foxwarm-turn-rail-shell')
  assert.equal(slot.width, 20)
  assert.ok(Math.abs(slot.right - container.right) < 0.5, 'the label sits in the scroller\'s right column')
  assert.deepEqual(button, detailedButton, 'where Detailed draws it')
  assert.ok(Math.abs(shell.bottom - slot.top) < 0.5 && Math.abs(slot.height - 22) < 0.5, `the rail ends where the label starts: ${shell.bottom} / ${slot.top}`)
  assert.ok(button.top >= slot.top && button.bottom <= slot.bottom, 'the label stays in its slot')
  await page.close()
})

test('the rail sizes its window, caps and the scroll buttons around the usage label', async () => {
  const page = await openChat({ usage: true })
  await page.waitForSelector('.foxwarm-context-usage-slot .foxwarm-context-scrollbar-info-button')
  // Jump to the first turn so the lower cap and both scroll buttons show.
  await page.focus('.foxwarm-turn-rail-focus')
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await page.waitForSelector('[data-chat-scroll-button="bottom"]')
  await page.$eval('.foxwarm-chat-messages', element => { element.scrollTop -= 400 })
  await page.waitForSelector('[data-chat-scroll-button="top"]')
  await page.waitForSelector('.foxwarm-turn-rail-cap[data-cap="later"]')
  const rail = await railState(page)
  assert.equal(rail.indices.length, Math.floor((rail.railHeight - 12 - 60) / 8), `the window fits the shorter track: ${rail.indices.length} turns on ${rail.railHeight}px`)
  const slot = await box(page, '.foxwarm-context-usage-slot')
  const cap = await box(page, '.foxwarm-turn-rail-cap[data-cap="later"]')
  assert.ok(cap.bottom <= slot.top, `the lower cap ends above the label: ${cap.bottom} / ${slot.top}`)
  for (const name of ['top', 'bottom']) {
    const button = await box(page, `[data-chat-scroll-button="${name}"]`)
    assert.ok(!overlaps(button, slot) && button.right <= slot.left - 4, `${name} button clears the label`)
  }
  // The lower cap still opens every turn.
  const capCentre = { x: cap.left + cap.width / 2, y: cap.top + cap.height / 2 }
  await page.mouse.click(capCentre.x, capCentre.y)
  await page.waitForSelector('.foxwarm-turn-rail[data-overview]')
  await page.close()
})

test('the usage label shows while the turn index loads, and leaves with the rail column', async () => {
  const loading = await openChat({ usage: true, delayTurns: true })
  await loading.waitForSelector('.foxwarm-context-usage-slot .foxwarm-context-scrollbar-info-button')
  assert.equal(await loading.$('.foxwarm-turn-rail-shell'), null, 'the index is still loading')
  assert.equal(await loading.$eval('.foxwarm-chat-messages', element => element.getAttribute('data-show-system-scrollbar')), 'false')
  const container = await box(loading, '.foxwarm-chat-messages')
  const slot = await box(loading, '.foxwarm-context-usage-slot')
  assert.ok(Math.abs(slot.right - container.right) < 0.5 && slot.width === 20, 'in the reserved column')
  await loading.evaluate(() => window.resolveFixtureTurns())
  await loading.waitForSelector('.foxwarm-turn-rail-tick, .foxwarm-turn-rail-groove')
  assert.ok(Math.abs((await box(loading, '.foxwarm-turn-rail-shell')).bottom - slot.top) < 0.5, 'the rail arrives above the label')
  // Turning the rail off returns the native scrollbar and its column, and the label with it.
  await loading.evaluate(() => { localStorage.setItem('foxwarm.turnRail.show', 'false'); window.dispatchEvent(new Event('foxwarm-turn-rail-settings')) })
  await loading.waitForFunction(() => !document.querySelector('.foxwarm-turn-rail-shell'))
  assert.equal(await loading.$('.foxwarm-context-scrollbar-info-button'), null, 'no column, no label')
  assert.equal(await loading.$eval('.foxwarm-chat-messages', element => element.getAttribute('data-show-system-scrollbar')), 'true')
  await loading.evaluate(() => localStorage.removeItem('foxwarm.turnRail.show'))
  await loading.close()

  // A failed index returns the native scrollbar without the column.
  const failed = await openChat({ usage: true, failTurns: true })
  await failed.waitForFunction(() => document.querySelector('.foxwarm-chat-messages')?.getAttribute('data-show-system-scrollbar') === 'true')
  assert.equal(await failed.$('.foxwarm-context-scrollbar-info-button'), null)
  await failed.close()

  // Below the 768px band, as in Detailed, there is no label.
  const narrow = await openChat({ usage: true, width: 600 })
  assert.equal(await narrow.$('.foxwarm-context-scrollbar-info-button'), null)
  await narrow.close()
})
