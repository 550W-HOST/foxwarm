// Setup's YAML editors scroll inside themselves: with a long document and a very long line, the
// CodeMirror scroller is the scroll container on both axes, the editor keeps the height its Setup
// section gives it, the tab panel and the page stay put, Save stays in view at the end of the
// document, and wheel scrolling over the editor moves the editor. A short window keeps the editor
// minimum and the panel scrolls above the fixed Models footer, as D-setup-editor-height describes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

// Optional evidence: each editor scrolled to its end, at a normal and a short window height.
const shots = screenshotDir(import.meta.url)
const theme = JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: 'light' })
const SECTIONS = {
  models: { label: 'Models YAML editor', save: 'Save models' },
  config: { label: 'Application config YAML editor', save: 'Save config' },
  authorization: { label: 'Tool authorization YAML editor', save: 'Save policy' },
}
const LAST = 'last-line-marker'
// Several hundred lines, one of them far wider than any window, ending with a recognizable line.
const filler = name => Array.from({ length: 400 }, (_, index) => `# ${name} filler line ${index + 1}`).join('\n')
  + `\n# ${'very-long-line-'.repeat(200)}end\n# ${LAST}\n`

async function openSection(page, section) {
  await page.evaluate(() => { location.hash = 'setup' })
  await chooseManagementSection(page, section)
  if (section === 'models') { await page.waitForSelector('[data-models-view="yaml"]'); await page.click('[data-models-view="yaml"]') }
  await page.waitForSelector(`[aria-label="${SECTIONS[section].label}"][data-editor-ready="true"] .cm-scroller`, { visible: true })
}

// Geometry of the editor, its scroller, the tab panel, the page and the Save button.
const measure = (page, section) => page.evaluate(({ label, save, panelId }) => {
  const editor = document.querySelector(`[aria-label="${label}"]`)
  const scroller = editor.querySelector('.cm-scroller')
  const section = document.getElementById(panelId)
  const panel = section.querySelector('[data-models-scroll]') ?? section
  const button = [...section.querySelectorAll('button')].find(node => node.textContent.trim() === save)
  const rect = node => { const box = node.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height } }
  // Every ancestor of the editor, up to the document, that is scrolled.
  const scrolling = []
  for (let node = editor; node; node = node.parentElement) {
    if (node.scrollTop > 0 || node.scrollLeft > 0) scrolling.push(node.id || node.className.toString().slice(0, 40) || node.tagName)
  }
  const lastLine = [...editor.querySelectorAll('.cm-line')].find(line => line.textContent.includes('last-line-marker'))
  return {
    viewport: { width: innerWidth, height: innerHeight },
    pageScroll: document.scrollingElement.scrollTop + document.scrollingElement.scrollLeft,
    pageOverflow: document.scrollingElement.scrollHeight - document.scrollingElement.clientHeight,
    editor: rect(editor),
    scroller: { ...rect(scroller), scrollTop: scroller.scrollTop, scrollLeft: scroller.scrollLeft, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight, scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth },
    section: rect(section),
    panel: { ...rect(panel), scrollTop: panel.scrollTop, scrollHeight: panel.scrollHeight, clientHeight: panel.clientHeight },
    save: rect(button),
    lastLine: lastLine ? rect(lastLine) : null,
    scrolling,
  }
}, { label: SECTIONS[section].label, save: SECTIONS[section].save, panelId: `setup-panel-${section}` })

const inside = (inner, outer) => inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1

async function checkSection(page, section, short) {
  const where = `${section} at ${short ? 'short' : 'normal'} height`
  await openSection(page, section)
  const start = await measure(page, section)
  // The editor is bounded by its section, so its scroller overflows.
  assert(start.scroller.scrollHeight > start.scroller.clientHeight + 2000, `${where}: scroller holds the long document ${JSON.stringify(start.scroller)}`)
  assert(start.editor.height < start.viewport.height, `${where}: editor fits the window ${JSON.stringify(start.editor)}`)
  assert.equal(start.pageScroll, 0, `${where}: page not scrolled`)
  assert(start.pageOverflow <= 0, `${where}: page has nothing to scroll ${start.pageOverflow}`)
  if (!short) {
    // A normal window shows the whole editor section: the editor and Save inside the unscrolled
    // panel, including Config now that channel status has its own section.
    assert.deepEqual(start.scrolling, [], `${where}: no ancestor of the editor is scrolled`)
    assert(inside(start.save, start.section), `${where}: Save inside the panel ${JSON.stringify(start)}`)
    assert(start.panel.scrollHeight <= start.panel.clientHeight + 1, `${where}: panel does not overflow ${JSON.stringify(start.panel)}`)
  } else {
    // A short window keeps the editor minimum; the panel scrolls, the editor still doesn't grow.
    assert(start.editor.height >= 280 && start.editor.height < 400, `${where}: editor keeps its minimum ${JSON.stringify(start.editor)}`)
  }

  // Wheel over the editor scrolls the editor and nothing else.
  const visibleBottom = Math.min(start.scroller.bottom, start.viewport.height)
  await page.mouse.move((start.scroller.left + start.scroller.right) / 2, (Math.max(start.scroller.top, 0) + visibleBottom) / 2)
  await page.mouse.wheel({ deltaY: 900 })
  await until(async () => (await measure(page, section)).scroller.scrollTop > 0, `${where}: wheel scrolls the editor`)
  const wheeled = await measure(page, section)
  assert.equal(wheeled.panel.scrollTop, start.panel.scrollTop, `${where}: wheel over the editor leaves the panel`)
  assert.equal(wheeled.pageScroll, 0, `${where}: wheel over the editor leaves the page`)

  // Keyboard: Ctrl+End reaches the end of the document inside the editor; Save stays in view.
  await page.focus(`[aria-label="${SECTIONS[section].label}"] [role="textbox"]`)
  await page.keyboard.down('Control'); await page.keyboard.press('End'); await page.keyboard.up('Control')
  await until(async () => {
    const end = await measure(page, section)
    return end.lastLine && inside(end.lastLine, end.scroller)
  }, `${where}: last line scrolled into view`)
  const end = await measure(page, section)
  assert(end.scroller.scrollTop >= end.scroller.scrollHeight - end.scroller.clientHeight - 2, `${where}: scroller at its end ${JSON.stringify(end.scroller)}`)
  assert.equal(end.pageScroll, 0, `${where}: page not scrolled at the end`)
  // Setup's editors wrap (as they did with Monaco): the long line wraps inside the editor and
  // widens neither the scroller nor the page.
  assert(end.scroller.scrollWidth <= end.scroller.clientWidth + 1, `${where}: long line wraps ${JSON.stringify(end.scroller)}`)
  if (!short) {
    assert.deepEqual(end.scrolling, [], `${where}: no ancestor of the editor scrolled at the end`)
    assert(inside(end.save, { top: 0, bottom: end.viewport.height }) && inside(end.save, end.section), `${where}: Save visible at the end ${JSON.stringify(end)}`)
  }
  if (shots) await page.screenshot({ path: join(shots, `setup-${section}-${short ? 'short' : 'normal'}.png`) })

  if (short) {
    // Scrolling the section outside the editor reveals the final line. Models keeps its Save
    // action fixed; the other editors scroll to their Save buttons.
    const panelMax = end.panel.scrollHeight - end.panel.clientHeight
    const visiblePanel = state => ({ top: Math.max(state.panel.top, 0), bottom: Math.min(state.panel.bottom, state.viewport.height) })
    if (section === 'models') {
      assert(inside(end.save, end.section) && end.save.top >= end.panel.bottom, `${where}: Models footer visible ${JSON.stringify(end)}`)
    } else {
      assert(end.panel.scrollTop < panelMax - 1 && !inside(end.save, visiblePanel(end)), `${where}: Save needs the panel to scroll ${JSON.stringify(end)}`)
    }
    assert(end.panel.left + 8 < end.editor.left, `${where}: panel padding beside the editor ${JSON.stringify(end)}`)
    await page.mouse.move(end.panel.left + 8, (visiblePanel(end).top + visiblePanel(end).bottom) / 2)
    await page.mouse.wheel({ deltaY: 600 })
    await until(async () => (await measure(page, section)).panel.scrollTop >= panelMax - 1, `${where}: wheel outside the editor scrolls the panel`)
    const reached = await measure(page, section)
    assert.equal(reached.scroller.scrollTop, end.scroller.scrollTop, `${where}: wheel outside the editor leaves the editor`)
    if (section === 'models') {
      assert.deepEqual(reached.save, start.save, `${where}: Save stays fixed throughout`)
      assert(inside(reached.lastLine, visiblePanel(reached)), `${where}: last line above Save ${JSON.stringify(reached)}`)
    } else assert(inside(reached.save, visiblePanel(reached)), `${where}: Save inside the panel's visible box ${JSON.stringify(reached)}`)
    assert(reached.editor.height >= 280 && reached.editor.height < 300, `${where}: editor keeps its minimum ${JSON.stringify(reached.editor)}`)
    assert.equal(Math.round(reached.editor.height), Math.round(end.editor.height), `${where}: editor height unchanged`)
    assert.equal(reached.pageScroll, 0, `${where}: page not scrolled`)
    if (shots) await page.screenshot({ path: join(shots, `setup-${section}-short-save.png`) })
  }
}

test('Setup YAML editors scroll inside themselves', { timeout: 240_000 }, async () => {
  const fixture = await createHostFixture('setup-editor-scroll', {
    onPage: page => page.evaluateOnNewDocument(light => {
      if (!localStorage.getItem('foxwarm_theme_selection_v3')) localStorage.setItem('foxwarm_theme_selection_v3', light)
    }, theme),
  })
  let failed = true
  try {
    if (shots) await mkdir(shots, { recursive: true })
    await appendFile(join(fixture.data, 'state/config.yaml'), filler('config'))
    await writeFile(join(fixture.data, 'state/tool-authorization.yaml'), 'version: 1\nrules:\n  - id: allow-read\n    tool: {source: node, name: read}\n    action: allow\n' + filler('policy'))
    await fixture.start()
    await fixture.save('default: prov/model-a\nproviders:\n  prov:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic-key\n    models: [model-a]\n' + filler('models'))
    // Saving models completes first run; choosing the mode up front keeps the choice screen away.
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
    const page = await fixture.openApp()
    for (const [height, short] of [[820, false], [440, true]]) {
      await page.setViewport({ width: 1200, height })
      await page.reload({ waitUntil: 'domcontentloaded' }); await waitForWebUiReady(page)
      for (const section of Object.keys(SECTIONS)) await checkSection(page, section, short)
    }
    failed = false
  } finally {
    if (failed) await fixture.retainDiagnostics()
    await fixture.cleanup()
  }
})
