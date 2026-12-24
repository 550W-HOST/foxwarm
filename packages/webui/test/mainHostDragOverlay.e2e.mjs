// A drag that performs a workbench action settles its overlay where it was released instead of
// flying back to the source; a drop outside every target keeps the return animation. Sessions
// exercise the shared overlay that tabs and panes also use. FOXWARM_SCREENSHOT_DIR=<dir> saves
// screenshots of both drops when set.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'

const STATE_KEY = 'foxwarm_workbench_state_v4'
const LIST = '[data-session-list-scroll-container]'
const shots = screenshotDir(import.meta.url)

const workbenchTabs = page => page.evaluate(key => {
  const raw = localStorage.getItem(key)
  return raw ? Object.keys(JSON.parse(raw).state.tabsById) : []
}, STATE_KEY)

// Start a session row drag and return its source row point and a release helper that samples the
// overlay's position every frame around mouseup.
async function startRowDrag(page, sessionId) {
  const row = await page.$(`${LIST} [data-session-id="${sessionId}"]`)
  assert.ok(row, `expected the ${sessionId} session row`)
  await row.evaluate(element => element.scrollIntoView({ block: 'center' }))
  const box = await row.boundingBox()
  assert.ok(box, `expected a visible ${sessionId} row`)
  const x = box.x + box.width * 0.45
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 14, y, { steps: 3 })
  await page.waitForSelector('[data-session-drag-overlay]', { timeout: 5000 })
  return { source: { x: box.x + box.width / 2, y: box.y + box.height / 2 } }
}

async function overlayCenter(page) {
  return page.evaluate(() => {
    const overlay = document.querySelector('[data-session-drag-overlay]')
    if (!overlay) return null
    const box = overlay.parentElement.getBoundingClientRect()
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  })
}

// Record one sample per animation frame, beginning just before mouseup, on the overlay wrapper
// (PositionedOverlay), whose transform the drop animation moves. Samples stop after 45 frames.
async function releaseWithSamples(page) {
  await page.evaluate(() => {
    const probe = window.__dropProbe = { samples: [], dropAt: null, frames: 0 }
    window.addEventListener('pointerup', () => { probe.dropAt = performance.now() }, { capture: true, once: true })
    const sample = () => {
      const overlay = document.querySelector('[data-session-drag-overlay]')
      if (overlay) {
        const box = overlay.parentElement
        const rect = box.getBoundingClientRect()
        const style = getComputedStyle(box)
        probe.samples.push({
          t: performance.now(), present: true,
          x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
          left: rect.left, top: rect.top,
          opacity: Number(style.opacity), transform: style.transform,
        })
      } else {
        probe.samples.push({ t: performance.now(), present: false })
      }
      probe.frames += 1
      if (probe.frames < 45) requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })
  await page.mouse.up()
  await page.waitForFunction(() => window.__dropProbe.frames >= 45, { timeout: 5000 })
  const probe = await page.evaluate(() => window.__dropProbe)
  assert.ok(probe.dropAt !== null, 'expected the drop event to fire')
  return probe
}

const maxDistanceFrom = (samples, origin) => samples.reduce((max, sample) =>
  Math.max(max, Math.hypot(sample.x - origin.x, sample.y - origin.y)), 0)

test('a performed drop settles in place while a failed drop returns to its source', { timeout: 120000 }, async () => {
  const fixture = await createHostFixture('drag-overlay')
  try {
    await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9\n    models: [wire]\n')
    await fixture.start()
    for (const sessionId of ['drag-into-pane', 'drag-blank']) {
      const created = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId })
      assert.equal(created.status, 200, JSON.stringify(created.body))
    }
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 900 })
    await page.waitForSelector(`${LIST} [data-session-id="drag-into-pane"]`)
    await page.waitForSelector(`${LIST} [data-session-id="drag-blank"]`)
    const shot = async name => {
      if (!shots) return
      await mkdir(shots, { recursive: true })
      await page.screenshot({ path: join(shots, name + '.png'), captureBeyondViewport: false })
    }

    // Successful drop: drag the session row to the pane's centre drop zone.
    await startRowDrag(page, 'drag-into-pane')
    const centre = await page.waitForSelector('[data-workbench-pane-drop="center"]', { visible: true })
    const centreBox = await centre.boundingBox()
    assert.ok(centreBox, 'expected the pane centre drop target')
    await page.mouse.move(centreBox.x + centreBox.width / 2, centreBox.y + centreBox.height / 2, { steps: 8 })
    await until(() => page.evaluate(() => {
      const drop = document.querySelector('[data-workbench-pane-drop="center"]')
      return !!drop && /border-fw-accent-border/.test(drop.className)
    }), 'the pane centre target accepts the session')
    const release = await overlayCenter(page)
    assert.ok(release, 'expected the overlay at the drop point')
    await shot('session-drop-into-pane')
    const successProbe = await releaseWithSamples(page)
    const successAfter = successProbe.samples.filter(sample => sample.present && sample.t >= successProbe.dropAt)
    if (successAfter.length > 0) {
      const drift = maxDistanceFrom(successAfter, release)
      assert.ok(drift < 2.5, `successful drop moved the overlay ${drift.toFixed(1)}px instead of settling at ${release.x},${release.y}: ${JSON.stringify(successAfter)}`)
      const lastPresent = Math.max(...successAfter.map(sample => sample.t))
      assert.ok(lastPresent - successProbe.dropAt <= 1000, `successful drop kept the overlay for ${(lastPresent - successProbe.dropAt).toFixed(0)}ms: ${JSON.stringify(successAfter.map(sample => ({ dt: sample.t - successProbe.dropAt, opacity: sample.opacity, transform: sample.transform })))}`)
    }
    const dropped = await until(async () => {
      const tabs = await workbenchTabs(page)
      return tabs.includes('chat:drag-into-pane') ? tabs : null
    }, 'the dropped session opened in a pane tab')
    assert.ok(dropped.includes('chat:drag-into-pane'))

    // Failed drop: release outside every target; the overlay returns toward the source row and
    // nothing opens.
    const tabsBefore = await workbenchTabs(page)
    const { source } = await startRowDrag(page, 'drag-blank')
    await page.mouse.move(2, 2, { steps: 8 })
    await sleep(50)
    const failureRelease = await overlayCenter(page)
    assert.ok(failureRelease, 'expected the overlay before the failed drop')
    await shot('session-drop-blank')
    const failureProbe = await releaseWithSamples(page)
    const failureAfter = failureProbe.samples.filter(sample => sample.present && sample.t >= failureProbe.dropAt)
    assert.ok(failureAfter.length >= 2, 'expected a return animation after a failed drop')
    const towardSource = { x: source.x - failureRelease.x, y: source.y - failureRelease.y }
    const progress = failureAfter.map(sample =>
      ((sample.x - failureRelease.x) * towardSource.x + (sample.y - failureRelease.y) * towardSource.y))
    assert.ok(Math.max(...progress) > 20, `failed drop did not travel back toward the source: ${JSON.stringify(failureAfter)}`)
    assert.ok(maxDistanceFrom(failureAfter, failureRelease) > 20, 'failed drop left the overlay in place')
    await until(async () => {
      const state = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).state, STATE_KEY)
      return Object.values(state.tabsById).every(tab => tab.sessionId !== 'drag-blank')
    }, 'the failed drop opened no tab')
    const tabsAfter = await workbenchTabs(page)
    assert.deepEqual(tabsAfter.sort(), tabsBefore.sort())
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
