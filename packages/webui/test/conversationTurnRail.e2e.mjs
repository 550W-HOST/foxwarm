import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { startChatFixture } from './chatFixture.mjs'

// The Conversation turn scrollbar in the actual Chat: 600 Archive rows alternate user and
// model, so the Session has 300 turns while only the recent rows are loaded and mounted.

let browser
let fixtureUrl
let fixture

before(async () => {
  fixture = await startChatFixture()
  ;({ browser, fixtureUrl } = fixture)
})

after(() => fixture?.close())

async function openChat({ touch = false, query = '' } = {}) {
  const page = await browser.newPage()
  await page.setViewport({ width: touch ? 390 : 1000, height: 760, hasTouch: touch })
  await page.evaluateOnNewDocument(() => { window.fixtureIncomingTurns = [299] })
  await page.goto(`${fixtureUrl}?continuous=1${query}`, { waitUntil: 'load' })
  await page.waitForFunction(() => window.fixtureHistoryRequestCount === 1)
  await page.evaluate(() => {
    window.resolveFixtureHistory(0, [{ role: 'model', parts: [{ text: 'Generated summary, not original history' }], __meta: { contextBlock: { id: 1, level: 1, sourceKind: 'message', rawStartSeq: 1, rawEndSeq: 594 } } }, ...window.fixtureArchive.slice(-6)], 1, { latestSeq: 600 })
  })
  await page.waitForSelector('[data-chat-message-anchor-key="seq-local-600"]')
  await page.waitForFunction(() => document.querySelectorAll('.foxwarm-turn-rail-tick').length === 300)
  return page
}

const railState = page => page.evaluate(() => {
  const rail = document.querySelector('.foxwarm-turn-rail').getBoundingClientRect()
  const current = document.querySelector('.foxwarm-turn-rail-current').getBoundingClientRect()
  const thumb = document.querySelector('.foxwarm-turn-rail-thumb').getBoundingClientRect()
  const index = Math.round(((current.top + current.height / 2) - rail.top - 6) / (rail.height - 12) * 300 - 0.5)
  return { index, thumbTop: thumb.top - rail.top, thumbBottom: thumb.bottom - rail.top, railHeight: rail.height }
})

const waitForCurrent = (page, index) => page.waitForFunction(index => {
  const rail = document.querySelector('.foxwarm-turn-rail').getBoundingClientRect()
  const current = document.querySelector('.foxwarm-turn-rail-current').getBoundingClientRect()
  return Math.round(((current.top + current.height / 2) - rail.top - 6) / (rail.height - 12) * 300 - 0.5) === index
}, { timeout: 3000 }, index)

const turnPoint = async (page, index) => {
  const rail = await (await page.$('.foxwarm-turn-rail')).boundingBox()
  return { x: rail.x + rail.width / 2, y: rail.y + 6 + (rail.height - 12) * (index + 0.5) / 300 }
}

const anchorOffset = (page, seq) => page.evaluate(seq => {
  const row = document.querySelector(`[data-chat-message-anchor-key="seq-local-${seq}"]`)
  return row ? row.getBoundingClientRect().top - document.querySelector('.foxwarm-chat-messages').getBoundingClientRect().top : null
}, seq)

const waitForTurnAtTop = (page, seq) => page.waitForFunction(seq => {
  const row = document.querySelector(`[data-chat-message-anchor-key="seq-local-${seq}"]`)
  const offset = row && row.getBoundingClientRect().top - document.querySelector('.foxwarm-chat-messages').getBoundingClientRect().top
  return offset !== null && Math.abs(offset - 8) < 2
}, { timeout: 5000 }, seq)

test('turn scrollbar replaces the native scrollbar, spans every Archive turn and marks the latest while following', async () => {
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
  assert.match(state.focusLabel, /^Turn 300 of 300: Original narrative 599/)
  const rail = await railState(page)
  assert.equal(rail.index, 299, 'the latest turn is current while following')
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
  assert.match(preview, /^292 \/ 300/)
  assert.match(preview, /Original narrative 583/)
  await page.mouse.down()
  await page.mouse.up()
  await waitForTurnAtTop(page, 583)
  assert.ok(await page.$('button[aria-label="Scroll to bottom"]'), 'a jump detaches follow')
  await page.waitForFunction(() => {
    const rail = document.querySelector('.foxwarm-turn-rail').getBoundingClientRect()
    const current = document.querySelector('.foxwarm-turn-rail-current').getBoundingClientRect()
    return Math.round(((current.top + current.height / 2) - rail.top - 6) / (rail.height - 12) * 300 - 0.5) === 291
  })
  // The bottom control rejoins follow and the latest turn becomes current again.
  await page.click('button[aria-label="Scroll to bottom"]')
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Scroll to bottom"]'))
  await page.waitForFunction(() => {
    const rail = document.querySelector('.foxwarm-turn-rail').getBoundingClientRect()
    const current = document.querySelector('.foxwarm-turn-rail-current').getBoundingClientRect()
    return Math.round(((current.top + current.height / 2) - rail.top - 6) / (rail.height - 12) * 300 - 0.5) === 299
  })
  await page.close()
})

test('a jump outside the loaded window loads Archive pages around the turn and positions it', async () => {
  const page = await openChat()
  const before = await page.evaluate(() => window.fixtureArchiveRequests.length)
  const point = await turnPoint(page, 10)
  await page.mouse.click(point.x, point.y)
  await waitForTurnAtTop(page, 21)
  const requests = await page.evaluate(count => window.fixtureArchiveRequests.slice(count), before)
  assert.ok(requests.some(url => url.includes('beforeSeq=22')) && requests.some(url => url.includes('afterSeq=21')), `two bounded pages around the turn: ${requests.join(', ')}`)
  await waitForCurrent(page, 10)
  assert.ok(await page.$('button[aria-label="Scroll to bottom"]'))
  // Returning to the bottom loads the latest page again and follows.
  await page.click('button[aria-label="Scroll to bottom"]')
  await page.waitForSelector('[data-chat-message-anchor-key="seq-local-600"]')
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Scroll to bottom"]'))
  await page.close()
})

test('dragging scrubs turn by turn and the turn under the pointer ends at the top', async () => {
  const page = await openChat()
  const start = await turnPoint(page, 290)
  const end = await turnPoint(page, 280)
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await waitForTurnAtTop(page, 581)
  for (let step = 1; step <= 5; step++) await page.mouse.move(end.x, start.y + (end.y - start.y) * step / 5)
  await page.mouse.up()
  await waitForTurnAtTop(page, 561)
  await waitForCurrent(page, 280)
  await page.close()
})

test('keyboard moves between turns with one tab stop and Enter jumps', async () => {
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
  await page.keyboard.press('Enter')
  await waitForTurnAtTop(page, 1)
  await page.keyboard.press('End')
  assert.match(await page.$eval('.foxwarm-turn-rail-focus', element => element.getAttribute('aria-label')), /^Turn 300 of 300/)
  await page.close()
})

test('touch shows the rail only while scrolling and a tap jumps', async () => {
  const page = await openChat({ touch: true })
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-turn-rail-shell')).opacity === '0', { timeout: 4000 })
  await page.$eval('.foxwarm-chat-messages', element => { element.scrollTop -= 200 })
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-turn-rail-shell')).opacity === '1')
  const shell = await (await page.$('.foxwarm-turn-rail-shell')).boundingBox()
  const container = await (await page.$('.foxwarm-chat-messages')).boundingBox()
  assert.ok(shell.y + shell.height < container.y + container.height - 40, 'the narrow rail stops above the Composer')
  const point = await turnPoint(page, 280)
  await page.touchscreen.tap(point.x, point.y)
  await waitForTurnAtTop(page, 561)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.foxwarm-turn-rail-shell')).opacity === '0', { timeout: 4000 })
  await page.close()
})
