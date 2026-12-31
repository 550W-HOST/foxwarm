// The status row's text in a browser: every change of what it says is one left-to-right wipe with a
// smooth width, a burst of changes goes straight to the latest text without a gap or an overlap,
// and first text, countdowns, loading and reduced motion change in place. Uses the built CSS.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import puppeteer from 'puppeteer-core'

const source = `
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { flushSync } from 'react-dom'
  import ProcessingStatus from './src/components/ProcessingStatus'
  import BackgroundActivity from './src/components/BackgroundActivity'
  let root, base
  window.start = props => { root?.unmount(); base = { sessionBusy: true, sessionQueueLength: 0, turnIncomplete: false, loading: false, isMobile: false, ...props }; root = createRoot(document.querySelector('#root')) }
  window.show = props => flushSync(() => root.render(<ProcessingStatus {...base} {...props} />))
  window.line = (commands, children) => ({ backgroundLine: true, background: commands || children ? <BackgroundActivity sessionId="fixture" commands={commands} children={children} onShowChildren={() => { window.opened = true }} /> : undefined })
  const tool = { name: 'exec', source: 'node', nodeId: 'box', details: 1 }
  window.states = {
    playful: () => ({ runtimeState: { state: 'requesting-model' } }),
    heading: text => ({ runtimeState: { state: 'requesting-model', activity: { latest: 'reasoning', reasoning: text } } }),
    tool: (text, more) => ({ runtimeState: { state: 'running-tool', tool, activity: { latest: 'tool', tool: text }, ...(more ? { moreRunning: more } : {}) } }),
    wait: reason => ({ runtimeState: { state: 'waiting', waiting: { waitingFor: 'input', reason } } }),
    retry: (seconds, attempt = 2) => ({ runtimeState: { state: 'requesting-model', retry: { cause: 'connection-failed', attempt, nextAttempt: attempt, maxAttempts: 5, retryAt: Date.now() + seconds * 1000 } } }),
  }
  // The visible part of every text in the row, as shares of its width, and the width of the row's text.
  window.edges = () => {
    const box = document.querySelector('.fw-copy-wipe'), full = box.getBoundingClientRect()
    const inset = (element, side) => { const parts = getComputedStyle(element).clipPath.match(/inset\\(([^)]*)\\)/)?.[1].split(' ') ?? ['0px']; return parseFloat(parts[side === 'left' ? 3 : 1] ?? parts[side === 'left' ? 1 : 0] ?? 0) / 100 }
    return { width: full.width, height: full.height, top: full.top, text: document.querySelector('[data-runtime-caption]').textContent,
      layers: [...box.children].map(layer => ({ text: layer.textContent || layer.firstElementChild.dataset.text, leaving: 'leaving' in layer.dataset, faint: +getComputedStyle(layer).opacity,
        from: inset(layer, 'left'), to: 1 - inset(layer.firstElementChild, 'right') })) }
  }
  // Applies the changes at their times and records every frame until 'until'.
  window.film = (changes, until) => new Promise(done => {
    const start = performance.now(), frames = [], left = [...changes]
    const frame = () => {
      const at = performance.now() - start
      while (left.length && left[0][0] <= at) { const [, name, ...args] = left.shift(); window.show(window.states[name](...args)) }
      frames.push({ at, ...window.edges() })
      if (at < until) requestAnimationFrame(frame); else done(frames)
    }
    requestAnimationFrame(frame)
  })
`
let browser, bundle, css
before(async () => {
  const webui = fileURLToPath(new URL('..', import.meta.url))
  bundle = (await build({
    stdin: { contents: source, resolveDir: webui, loader: 'tsx' }, bundle: true, format: 'iife', write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"test"', 'import.meta.env': '{}' }, loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' }, logLevel: 'silent',
  })).outputFiles[0].text
  const assets = new URL('../dist/assets/', import.meta.url)
  css = (await Promise.all((await readdir(assets)).filter(name => /^index-.*\.css$/.test(name)).map(name => readFile(new URL(name, assets), 'utf8')))).join('\n')
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
})
after(async () => { await browser?.close() })

async function open({ width = 900, reduced = false } = {}) {
  const page = await browser.newPage()
  await page.setViewport({ width, height: 400 })
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }])
  await page.setContent('<div id="root" style="padding:20px"></div>')
  await page.addStyleTag({ content: css }); await page.addScriptTag({ content: bundle })
  return page
}
/** The layers meet edge to edge: no gap, no overlap, the latest text at the left. */
function meets({ layers }) {
  const seen = layers.filter(layer => layer.to - layer.from > .001).sort((a, b) => a.from - b.from)
  assert(Math.abs(seen[0].from) < .001 && Math.abs(seen.at(-1).to - 1) < .001, JSON.stringify(layers))
  for (let index = 1; index < seen.length; index++) assert(Math.abs(seen[index].from - seen[index - 1].to) < .02, JSON.stringify(layers))
}
const steps = frames => frames.slice(1).map((frame, index) => Math.abs(frame.width - frames[index].width))

test('each kind of text wipes into the next, and only decorative copy is faint', async () => {
  const page = await open()
  const changes = [['heading', 'Comparing the two exports'], ['tool', 'Count the rows'], ['tool', 'Check the totals of every region against the printed table'], ['wait', 'until the review is done'], ['playful']]
  await page.evaluate(() => { window.start(); window.show(window.states.playful()) })
  assert.equal(await page.$eval('.fw-copy-wipe', element => element.dataset.copyWipe), 'still', 'the first text is simply there')
  let before = await page.evaluate(() => window.edges())
  assert.equal(before.layers[0].faint, .6)
  for (const change of changes) {
    const frames = await page.evaluate(change => window.film([[0, ...change]], 700), change)
    const moving = frames.filter(frame => frame.layers.length === 2), last = frames.at(-1)
    assert(moving.length > 8, change[1]); frames.forEach(meets)
    for (const { layers: [old, fresh] } of moving) {
      assert.deepEqual([old.text, old.leaving, fresh.leaving], [before.layers.at(-1).text, true, false])
      assert.deepEqual([old.faint, fresh.faint], [before.layers.at(-1).faint, change[0] === 'playful' ? .6 : 1])
    }
    // Only the new text is text, from the first frame.
    assert(frames.every(frame => frame.text.endsWith(last.layers[0].text) && !frame.text.includes(before.layers.at(-1).text)))
    assert.equal(last.layers.length, 1); assert(new Set(frames.map(frame => `${frame.top} ${frame.height}`)).size === 1)
    const total = Math.abs(last.width - before.width)
    if (total > 20) assert(Math.max(...steps(frames)) < total * .5, `the width moves in steps: ${steps(frames).map(Math.round)}`)
    before = last
  }
  await page.close()
})

test('a burst of tools goes straight to the latest one', async () => {
  const page = await open()
  await page.evaluate(() => { window.start(); window.show(window.states.tool('Tool 0 with some words')) })
  const names = Array.from({ length: 8 }, (_, index) => `Tool ${index + 1}${' more'.repeat(index % 3 * 3)}`)
  const frames = await page.evaluate(names => window.film(names.map((name, index) => [index * 70, 'tool', name]), 1300), names)
  frames.forEach(meets)
  for (const frame of frames) {
    const latest = names[Math.min(names.length - 1, Math.floor(frame.at / 70))]
    assert.equal(frame.layers.at(-1).text, latest); assert.equal(frame.text, latest)
  }
  // Nothing waits: soon after the last change only its text is left, and the width didn't jump on the way.
  assert(frames.filter(frame => frame.at > 7 * 70 + 520).every(frame => frame.layers.length === 1))
  // The texts differ by more than 200 px.
  assert(Math.max(...steps(frames)) < 40, `${steps(frames).map(Math.round)}`)
  await page.close()
})

test('a countdown, a loading Session and reduced motion change in place', async () => {
  const page = await open()
  await page.evaluate(() => { window.start(); window.show(window.states.retry(9)) })
  const counted = await page.evaluate(() => window.film([[0, 'retry', 9], [300, 'retry', 8], [600, 'retry', 7], [900, 'retry', 7, 3]], 1200))
  assert(new Set(counted.map(frame => frame.text)).size >= 3); assert(counted.every(frame => frame.layers.length === 1))
  // Opening a Session: what is known only after loading isn't a change.
  await page.evaluate(() => { window.start({ loading: true, sessionBusy: false }); window.show({}) })
  const loaded = await page.evaluate(() => { window.show({ loading: false, ...window.states.wait('until the review is done') }); return window.edges() })
  assert.equal(loaded.layers.length, 1); assert.equal(loaded.layers[0].text, 'until the review is done')
  await page.close()
  const calm = await open({ reduced: true })
  await calm.evaluate(() => { window.start(); window.show(window.states.playful()) })
  const still = await calm.evaluate(() => window.film([[50, 'tool', 'Count the rows'], [150, 'wait', 'until the review is done']], 400))
  assert(still.every(frame => frame.layers.length === 1 && frame.layers[0].to === 1))
  await calm.close()
})

test('long text is cut on a phone, keeps its tooltip and details, and never pushes out the running count', async () => {
  const page = await open({ width: 390 })
  const long = 'Check the totals of every region against the printed table and write down what differs'
  await page.evaluate(() => { window.start({ isMobile: true }); window.show(window.states.playful()) })
  const frames = await page.evaluate(long => window.film([[0, 'tool', long, 2], [600, 'tool', 'Short', 2]], 1200), long)
  assert(frames.every(frame => frame.width <= 350)); assert.equal(new Set(frames.map(frame => `${frame.top} ${frame.height}`)).size, 1)
  await page.evaluate(long => window.show(window.states.tool(long, 2)), long); await new Promise(done => setTimeout(done, 600))
  const shown = await page.evaluate(() => {
    const text = document.querySelector('.fw-copy-wipe-text'), more = document.querySelector('[data-more-running]').getBoundingClientRect()
    return { cut: text.scrollWidth > text.clientWidth, title: text.title, more: more.right <= innerWidth - 20, width: document.documentElement.scrollWidth }
  })
  assert.deepEqual(shown, { cut: true, title: long, more: true, width: 390 })
  await page.click('button[data-runtime-caption]'); await page.waitForSelector('[data-runtime-details]')
  await page.close()
})

test('the line under the status keeps its place whatever runs and whatever the status says', async () => {
  for (const width of [900, 390]) {
    const page = await open({ width })
    const rows = await page.evaluate(async () => {
      window.start({ isMobile: innerWidth < 500 })
      const states = window.states, long = 'Check the totals of every region against the printed table and write down what differs'
      const seen = []
      for (const state of [{ sessionBusy: false }, states.tool('Short'), states.tool(long, 2), states.wait(long), { ...states.retry(9), onRetryNow: async () => true }, { sessionBusy: false, controlFeedback: { action: 'stop', status: 'error', message: 'Stop failed' } }]) for (const [commands, children] of [[0, 0], [1, 0], [0, 2], [12, 34]]) {
        window.show({ ...state, ...window.line(commands, children) })
        await new Promise(done => setTimeout(done, 480))
        const slot = document.querySelector('[data-processing-status-slot]').getBoundingClientRect(), line = document.querySelector('[data-background-line]')
        const parts = line ? [...line.querySelectorAll('button')].map(button => button.getBoundingClientRect()) : []
        seen.push({ failed: !!state.controlFeedback, running: commands + children, slot: slot.height, line: line && line.getBoundingClientRect().top - slot.top, left: parts[0] && parts[0].left - slot.left, right: Math.max(0, ...parts.map(part => part.right)), text: line?.textContent })
      }
      return seen
    })
    for (const row of rows) {
      if (row.failed) { assert.equal(row.slot, row.running ? 72 : 56); continue }
      assert.deepEqual([row.slot, row.line], [56, 32], JSON.stringify(row))
      if (row.running) assert.equal(row.left, 34); assert(row.right <= width - 20)
    }
    assert.deepEqual(rows.slice(0, 4).map(row => row.text), ['', '1 command running', '2 child sessions running', '12 commands · 34 child sessions running'])
    await page.close()
  }
})
