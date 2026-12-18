import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'

// Modal dialogs that close from their backdrop, mounted from their real components over a fetch
// stub: the file viewer, the sent version, New nodes, Delete node (a native <dialog>) and the mobile
// Workspace tools dialog (a native <dialog>). A text selection that starts in a dialog and ends on
// the backdrop keeps the dialog open and the selection; a press and release on the backdrop closes
// it, as Escape does.
const webui = new URL('..', import.meta.url).pathname
let browser, page, server, fixtureUrl

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the dialog browser test')
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React, { useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import FileViewerDialog from './src/components/FileViewerDialog'
    import { SentVersionDialog } from './src/components/SentVersionDialog'
    import NodeOnboardingModal, { useNodePendingApprovals } from './src/components/NodeOnboardingModal'
    import NodeActionsModal from './src/components/NodeActionsModal'
    import SessionList from './src/components/SessionList'
    import { initializeThemeRuntime, setThemeSelection } from './src/theme'
    import { initializeLocale } from './src/i18n'
    initializeThemeRuntime()
    setThemeSelection({ themeId: 'foxwarm.default', colorMode: 'light' })
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    window.fetch = async input => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/redaction')) return json({ enabled: true, seq: 4, state: 'available', slots: [{ kind: 'user', part: 0, text: 'Please mail Alice about the quarterly numbers before Friday.', available: true, ranges: [{ start: 12, length: 5, label: 'private_person', source: 'detected' }] }] })
      if (url.endsWith('/removal')) return json({ nodes: ['laptop'], canDelete: true })
      if (url.includes('/nodes/pending')) return json({ items: [], total: 0, nextOffset: null })
      return json({ error: 'Not available in this fixture' }, 500)
    }
    window.__closed = []
    const noop = () => {}
    const bounded = { hasMoreRoots: false, childPages: new Map(), branchLoadStates: new Map(), descendantBusy: new Map(), invalidationVersion: 0,
      onModeChange: noop, onFilterChange: noop, onLoadMoreRoots: noop, onLoadMoreChildren: noop, onExpandBranch: noop, onExpandBranches: noop, onRetryBranch: noop, onCollapseBranch: noop, loadState: { status: 'ready' }, onRetryLoad: noop }
    const notes = Array.from({ length: 30 }, (_, index) => 'line ' + (index + 1) + ' of the notes file').join('\\n')
    function Fixture() {
      const [open, setOpen] = useState(null)
      const pending = useNodePendingApprovals(false)
      window.__open = setOpen
      const close = () => { window.__closed.push(open); setOpen(null) }
      return <>
        {open === 'file' ? <FileViewerDialog title="notes.txt" subtitle="/work/demo/notes.txt" content={{ kind: 'text', text: notes }} onClose={close} /> : null}
        {open === 'sent' ? <SentVersionDialog sessionId="fixture/main" targets={[{ seq: 4 }]} onClose={close} /> : null}
        {open === 'onboarding' ? <NodeOnboardingModal pending={pending} onClose={close} onNodesChanged={async () => {}} nodes={[]} /> : null}
        {open === 'actions' ? <NodeActionsModal node={{ id: 'laptop', label: 'laptop', status: 'offline' }} onClose={close} onNodesChanged={async () => {}} /> : null}
        {open === 'mobile' ? <SessionList primaryTab="sessions" onSelectTab={noop} renderPage={() => null} sessions={[]} agents={[]}
          onSelectSession={noop} onSelectProposals={noop} codePath="/" codeNodeId="master" codeOpenInNewWindow={false}
          nodeTargets={[]} onRefreshNodeTargets={noop} onOpenCode={noop} onCodeNodeChange={noop} onCodePathChange={noop}
          onCodeOpenInNewWindowChange={noop} onCreateTerminalTab={noop} onCreateAgent={async () => {}} onCreateSession={async () => {}}
          idleNotificationModes={{}} onToggleIdleNotificationMode={noop} bounded={bounded} /> : null}
      </>
    }
    initializeLocale().then(() => createRoot(document.getElementById('root')).render(<Fixture />))
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'dialog-drag-fixture.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent', loader: { '.ttf': 'dataurl' } })
  server = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%}</style></head><body><div id="root"></div><script>localStorage.setItem('foxwarm_locale_v1', 'en')</script><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

// Each dialog: how to open it, its element, a text in it to select from, and whether it is native.
const dialogs = {
  file: { root: '[data-file-viewer]', text: '[data-file-viewer] [title="notes.txt"]' },
  sent: { root: '[data-sent-version-dialog]', text: '[data-sent-version-dialog] pre', ready: '[data-sent-version-dialog][data-sent-version-state="available"]' },
  onboarding: { root: '[aria-labelledby="node-onboarding-title"]', text: '#node-onboarding-title' },
  actions: { root: 'dialog[data-node-actions]', text: '#node-actions-title', native: true },
  mobile: { root: 'dialog[aria-labelledby="mobile-tool-title"]', text: '#mobile-tool-title', native: true, mobile: true },
}

async function load(mobile) {
  await page.setViewport(mobile ? { width: 390, height: 844, hasTouch: true } : { width: 1100, height: 900 })
  await page.goto(fixtureUrl, { waitUntil: 'load' })
  await page.waitForFunction(() => typeof window.__open === 'function')
}

async function open(name) {
  const dialog = dialogs[name]
  await page.evaluate(value => { window.getSelection().removeAllRanges(); window.__open(value) }, name)
  if (dialog.mobile) {
    await page.click('button[aria-label="Workspace tools"]')
    await page.click('[data-context-menu-key="terminal"]')
  }
  await page.waitForSelector(dialog.ready || dialog.text)
  return dialog
}

const isOpen = name => page.$(dialogs[name].root).then(Boolean)
// A point on the backdrop below the dialog, and one well inside it.
const points = name => page.$eval(dialogs[name].root, element => {
  const box = element.getBoundingClientRect()
  return { below: { x: box.left + box.width / 2, y: (box.bottom + innerHeight) / 2 }, inside: { x: box.left + box.width / 2, y: box.top + box.height / 2 }, box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom } }
})

async function dragSelect(name, to) {
  const start = await page.$eval(dialogs[name].text, element => { const box = element.getBoundingClientRect(); return { x: box.left + 2, y: box.top + box.height / 2 } })
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 12 })
  await page.mouse.up()
}

for (const name of Object.keys(dialogs)) {
  test(`${name}: a selection dragged out to the backdrop keeps the dialog and the selection`, async () => {
    await load(dialogs[name].mobile)
    await open(name)
    const { below, inside, box } = await points(name)
    assert.ok(below.y > box.bottom + 4, `the fixture leaves backdrop below the ${name} dialog`)

    const selected = () => page.evaluate(root => {
      const selection = window.getSelection()
      return selection.toString().trim().length > 0 && !!document.querySelector(root)?.contains(selection.anchorNode)
    }, dialogs[name].root)
    await dragSelect(name, below)
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(await isOpen(name), true, 'a drag that ends on the backdrop keeps the dialog')
    // Chromium shows no selection while the pointer is over a native modal dialog's ::backdrop.
    if (!dialogs[name].native) assert.equal(await selected(), true, 'the dragged text stays selected')
    else {
      // A selection dragged onto the dialog's own edge (its padding) keeps both.
      await page.evaluate(() => window.getSelection().removeAllRanges())
      await dragSelect(name, { x: inside.x, y: box.bottom - 3 })
      assert.equal(await isOpen(name), true, 'a drag that ends on the dialog padding keeps the dialog')
      assert.equal(await selected(), true, 'the dragged text stays selected')
    }

    // A press on the backdrop that is released in the dialog isn't a backdrop click either.
    await page.mouse.move(below.x, below.y)
    await page.mouse.down()
    await page.mouse.move(inside.x, inside.y, { steps: 6 })
    await page.mouse.up()
    assert.equal(await isOpen(name), true, 'a press that ends in the dialog keeps it')

    // Secondary clicks on the backdrop leave it open.
    await page.mouse.click(below.x, below.y, { button: 'right' })
    await page.mouse.click(below.x, below.y, { button: 'middle' })
    assert.equal(await isOpen(name), true, 'secondary clicks keep the dialog')

    if (dialogs[name].native) {
      // The dialog's own padding and edge are the dialog element itself, not its backdrop.
      await page.mouse.click(box.left + 3, inside.y)
      await page.mouse.click(inside.x, box.bottom - 3)
      assert.equal(await isOpen(name), true, 'clicks on the dialog padding keep it')
    }

    await page.mouse.click(below.x, below.y)
    await page.waitForFunction(root => !document.querySelector(root), {}, dialogs[name].root)
    // The mobile tools dialog closes itself; the others ask their owner once.
    assert.deepEqual(await page.evaluate(() => window.__closed), dialogs[name].mobile ? [] : [name])
  })
}

test('Escape and a backdrop tap still close', async () => {
  for (const name of Object.keys(dialogs)) {
    await load(dialogs[name].mobile)
    await open(name)
    await page.keyboard.press('Escape')
    await page.waitForFunction(root => !document.querySelector(root), {}, dialogs[name].root)
    if (!dialogs[name].mobile) continue
    await open(name)
    const { below } = await points(name)
    await page.touchscreen.tap(below.x, below.y)
    await page.waitForFunction(root => !document.querySelector(root), {}, dialogs[name].root)
  }
})
