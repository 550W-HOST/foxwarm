import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/components/conversationWindow.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'esm', write: false,
})
const { empty, mergeWindow, extendSuffix } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`)

// One model reply can replace the current clock, append multiple rows, or
// finish a clock without advancing the message frontier. HTTP samples the
// authoritative rows at an arbitrary point between request and delivery.
test('delayed ranges, subscription barriers and live suffixes agree with cold reads', () => {
  for (let seed = 1; seed <= 80; seed++) {
    let random = seed
    const pick = n => (random = Math.imul(random, 1664525) + 1013904223 >>> 0) % n
    let version = 1, latestSeq = 0, nextId = 0
    const truth = []
    const row = (id, dynamic = false) => ({ conversation: { key: `r${id}`, seq: latestSeq, lastSeq: latestSeq,
      activity: { dynamic, workedMs: pick(9000) } } })
    function commit() {
      const last = truth.at(-1)
      if (last?.conversation.activity.dynamic) truth[truth.length - 1] = row(nextId)
      if (!last?.conversation.activity.dynamic || pick(3)) {
        latestSeq++
        truth.push(row(++nextId))
        if (pick(2)) truth.push(row(++nextId, true))
      }
    }
    for (let i = 0; i < 200; i++) commit()
    function cold(start, end) {
      return { rows: truth.slice(start, end), version, latestSeq, hasEarlier: start > 0, hasLater: end < truth.length }
    }
    const tail = () => cold(Math.max(0, truth.length - 40), truth.length)
    const first = page => truth.findIndex(row => row.conversation.key === page.rows[0].conversation.key)
    function diff(old, live, full = false) {
      const offset = old.rows.indexOf(live.rows[0])
      let kept = 0
      if (!full && offset >= 0) while (kept < live.rows.length && old.rows[offset + kept] === live.rows[kept]) kept++
      return { ...live, rows: live.rows.slice(kept), after: live.rows[kept - 1]?.conversation.key, baseSeq: old.latestSeq }
    }
    function check(page, where) {
      assert.ok(page, where)
      const start = first(page)
      const expected = cold(start, start + page.rows.length)
      assert.equal(page.hasEarlier, expected.hasEarlier, where)
      assert.equal(page.hasLater, expected.hasLater, where)
      assert.deepEqual(page.rows, expected.rows, where)
    }
    let page = empty
    for (let i = 0; i < 90; i++) {
      let direction = page === empty ? 'initial' : ['earlier', 'later', 'around', 'latest', 'initial'][pick(5)]
      const base = page
      const anchor = page === empty ? 0 : first(page)
      const after = anchor + base.rows.length
      if (direction === 'earlier' && !anchor || direction === 'later' && !page.hasLater) direction = 'latest'
      if (direction === 'initial' && pick(3) === 0) version++
      const getRange = () => {
        if (direction === 'earlier') return cold(Math.max(0, anchor - 40), anchor)
        if (direction === 'later') return cold(after, Math.min(after + 40, truth.length))
        if (direction === 'around') {
          const start = pick(2) ? truth.length - 20 : pick(truth.length - 40)
          return cold(start, Math.min(start + 40, truth.length))
        }
        return tail()
      }
      let range, suffix
      const delay = pick(10), sample = pick(delay + 1)
      for (let j = 0; j <= delay; j++) {
        if (j === sample) range = getRange()
        if (j === delay) break
        // A changed subscription can supersede multiple pending writes. Diff
        // against the last received snapshot, not the latest model event.
        const old = tail()
        for (let k = 1 + pick(4); k > 0; k--) commit()
        const patch = diff(old, tail())
        suffix = extendSuffix(suffix, patch)
        if (page !== empty && version === page.version) {
          page = mergeWindow(page, undefined, 'latest', patch, null, 1)
          check(page, `live ${seed}:${i}:${j}`)
        }
      }
      page = mergeWindow(base, range, direction, suffix, null, 1)
      check(page, `response ${seed}:${i} ${direction} ${sample}/${delay}`)
      if (direction === 'earlier' && range.rows.length && pick(3)) {
        // A touch prepend has arrived, but the mounted window still starts
        // at the previous key. Keep that entire prefix during the fling.
        const waiting = range.rows[0].conversation.key
        const held = { start: 0, end: base.rows.at(-1).conversation.lastSeq }
        for (let step = 1 + pick(4); step > 0; step--) {
          const change = pick(8)
          if (change < 3) {
            // A deletion, compaction or projection change reuses the source
            // positions, but replaces the page before it can be revealed.
            if (change !== 2) version++
            const start = first(page)
            if (change === 0) truth.splice(start, 1)
            const edge = first(base)
            const fresh = cold(edge, Math.min(edge + 40, truth.length))
            page = mergeWindow(page, fresh, 'initial', undefined, null, false)
            assert.ok(!page.rows.some(r => r.conversation.key === waiting))
            check(page, `replaced ${seed}:${i}`)
            break
          }
          const baseline = tail()
          for (let n = 1 + pick(65); n > 0; n--) commit()
          // A replacement subscription can also carry a whole tail.
          const patch = diff(baseline, tail(), change === 3)
          page = mergeWindow(page, undefined, 'latest', patch, held, false)
          check(page, `held ${seed}:${i}:${step}`)
          assert.equal(page.rows[0].conversation.key, waiting)
        }
      }
    }
    const old = tail()
    if (truth.at(-1).conversation.activity.dynamic) truth[truth.length - 1] = row(nextId)
    page = mergeWindow(page, old, 'latest', { ...tail(), baseSeq: latestSeq }, null, 1)
    assert.deepEqual(page.rows.slice(-40), tail().rows)
    assert.ok(page.rows.every(r => !r.conversation.activity.dynamic))
  }
})
