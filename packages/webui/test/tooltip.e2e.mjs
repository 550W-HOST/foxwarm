import test, { before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'

// The shared tooltip (src/tooltip.ts) on plain controls: when the bubble shows and hides, what it
// says, and where it goes.
const webui = new URL('..', import.meta.url).pathname
const BUBBLE = '[data-tooltip-bubble]'
let browser, page, script

const html = `<!doctype html><meta charset="utf-8"><style>
  body { margin: 0; height: 100vh; overflow: hidden; }
  button { width: 32px; height: 32px; padding: 0; }
  #row, #edge, #open { position: absolute; }
  #row { left: 200px; top: 200px; display: flex; }
  #edge { right: 0; top: 0; }
  #open { left: 200px; top: 400px; }
  #pane { position: absolute; left: 500px; top: 200px; width: 80px; height: 60px; overflow: auto; }
  #other { position: absolute; left: 700px; top: 200px; width: 80px; height: 60px; overflow: auto; }
  dialog { width: 120px; height: 60px; padding: 0; overflow: hidden; }
  .fw-tooltip { position: fixed; inset: auto; margin: 0; padding: 4px 8px; width: max-content; max-width: 240px; pointer-events: none; }
</style>
<div id="row" title="Row title">
  <button id="a" aria-label="Alpha" data-tooltip><svg width="16" height="16"><rect width="16" height="16"/></svg></button>
  <button id="b" aria-label="Beta"></button>
  <button id="off" aria-label="Create" disabled></button>
  <button id="menu" aria-label="Menu" data-tooltip aria-haspopup="menu" aria-expanded="false"></button>
  <button id="text" aria-label="Go" data-tooltip>Go</button>
  <button id="plain">x</button>
</div>
<button id="edge" aria-label="A name long enough to reach past the window edge" data-tooltip></button>
<div id="pane"><button id="in" aria-label="Inside" data-tooltip></button><div style="height:400px"></div></div>
<div id="other"><div style="height:400px"></div></div>
<button id="open">o</button>
<dialog><button id="modal" aria-label="In a dialog" data-tooltip></button></dialog>`

before(async () => {
  const bundle = await build({
    absWorkingDir: webui, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, logLevel: 'silent',
    stdin: { contents: `import { installTooltips, tooltip } from './src/tooltip'; installTooltips(); window.tooltip = tooltip`, loader: 'ts', resolveDir: webui },
  })
  script = bundle.outputFiles[0].text
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
})
after(async () => { await browser?.close() })
beforeEach(async () => {
  await page?.close()
  page = await browser.newPage()
  await page.setViewport({ width: 1000, height: 600 })
  await page.setContent(html)
  await page.addScriptTag({ content: script })
  await page.evaluate(() => {
    const set = (id, options) => { for (const [name, value] of Object.entries(window.tooltip(options))) if (value !== undefined) document.getElementById(id).setAttribute(name, value) }
    set('b', { detail: 'What it does', keys: 'Ctrl+B' })
    set('off', { detail: 'Why not' })
  })
})

const shown = () => page.evaluate(selector => {
  const bubble = document.querySelector(selector)
  return bubble ? [...bubble.children].map(line => line.innerText.replace(/\s+/g, ' ').trim()) : null
}, BUBBLE)
const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

test('hovering shows the name at once, moving on replaces it and leaving hides it', async () => {
  await page.hover('#a')
  assert.deepEqual(await shown(), ['Alpha'])
  // The row's own title would open the browser's tooltip as well.
  assert.equal(await page.$eval('#a', element => element.title === '' && element.hasAttribute('title')), true)
  await page.hover('#b')
  assert.deepEqual(await shown(), ['BetaCtrlB', 'What it does'])
  assert.deepEqual(await page.$$eval(`${BUBBLE} kbd`, keys => keys.map(key => key.textContent)), ['Ctrl', 'B'])
  assert.deepEqual(await page.$eval('#b', element => [element.getAttribute('aria-description'), element.getAttribute('aria-keyshortcuts')]), ['What it does', 'Control+B'])
  assert.equal(await page.$eval(BUBBLE, element => element.getAttribute('aria-hidden')), 'true')
  assert.equal(await page.$$eval(BUBBLE, elements => elements.length), 1)
  await page.hover('#plain')
  assert.equal(await shown(), null)
})

test('a disabled control gives its reason; a visible label that says the same shows none', async () => {
  await page.hover('#off')
  assert.deepEqual(await shown(), ['Create', 'Why not'])
  await page.hover('#text')
  assert.equal(await shown(), null)
})

test('a press, Escape and a change of the control hide it', async () => {
  await page.hover('#a')
  await page.mouse.down()
  assert.equal(await shown(), null)
  await page.mouse.up()
  const box = await (await page.$('#a')).boundingBox()
  await page.mouse.move(box.x + 5, box.y + 5)
  assert.equal(await shown(), null, 'stays away until the pointer leaves')
  await page.hover('#plain')
  await page.hover('#a')
  assert.deepEqual(await shown(), ['Alpha'])
  await page.keyboard.press('Escape')
  assert.equal(await shown(), null)

  await page.hover('#menu')
  assert.deepEqual(await shown(), ['Menu'])
  await page.$eval('#menu', element => element.setAttribute('aria-expanded', 'true'))
  assert.equal(await shown(), null)
  await page.hover('#plain')
  await page.hover('#menu')
  assert.equal(await shown(), null, 'its menu is open')

  await page.hover('#b')
  assert.ok(await shown())
  await page.$eval('#b', element => element.remove())
  await frames()
  assert.equal(await shown(), null)
})

test('labeled buttons give only the reason or effect, to assistive technology too, and an open form hides its trigger\'s tooltip', async () => {
  const bundle = await build({
    absWorkingDir: webui, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, outdir: 'out', logLevel: 'silent', jsx: 'automatic',
    alias: webuiReactAliases, define: { 'process.env.NODE_ENV': '"test"' }, loader: { '.woff2': 'dataurl' },
    stdin: { loader: 'tsx', resolveDir: webui, contents: `
      import { createRoot } from 'react-dom/client'
      import CommitMarkerCard from './src/components/CommitMarkerCard'
      import CreateTabButton from './src/components/CreateTabButton'
      import QuestionContent from './src/components/QuestionContent'
      import { useNodesMenu } from './src/components/NodesMenu'
      const noop = () => {}
      const offline = { id: 'builder', displayName: 'builder', online: false, services: {} }
      function Nodes() {
        const menu = useNodesMenu({ nodeTargets: [offline], nodeTargetsLoaded: true, onRefreshNodeTargets: noop, current: { nodeId: 'builder', cwd: '/srv' }, openInNewWindow: false,
          onOpenInNewWindowChange: noop, pending: { requests: [], watch: () => noop }, onNodesChanged: async () => {}, onOpenAllNodes: noop, active: false, onOpenCode: noop, onOpenTerminal: noop }, 'below')
        return <><button ref={menu.triggerRef} id="nodes" onClick={menu.toggle}>Nodes</button>{menu.element}</>
      }
      const host = document.body.appendChild(document.createElement('div'))
      host.id = 'react'
      host.style.cssText = 'position:absolute;left:300px;top:260px;width:600px'
      createRoot(host).render(<>
        <CommitMarkerCard target={{ nodeId: 'master', path: '/srv/app', commitId: '0123456789ab' }} />
        <QuestionContent viaMessage text={'Done <foxwarm-file name="attachment1_plan.txt" node="builder" path="/srv/plan.txt" />'} />
        <CreateTabButton defaultNodeId="master" defaultPath="/" onCreate={noop} />
        <Nodes />
      </>)` },
  })
  await page.addStyleTag({ content: '#react button, [data-nodes-row] button { width: auto; }' })
  await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text })
  await page.waitForSelector('#react #nodes')
  const check = async (selector, reason) => {
    await page.hover('#plain')
    await page.hover(selector)
    assert.deepEqual(await shown(), [reason])
    assert.equal(await page.$eval(selector, element => element.getAttribute('aria-description')), reason)
  }
  await check('#react button[data-tooltip-detail="Code is unavailable"]', 'Code is unavailable')
  await check('[data-question-attachment] button', await page.$eval('[data-question-attachment] button', element => element.dataset.tooltipDetail))

  const arrow = '#react button[aria-label="Custom terminal tab"]'
  await page.hover(arrow)
  assert.deepEqual(await shown(), ['Custom terminal tab'])
  await page.click(arrow)
  await page.hover('#plain')
  await page.hover(arrow)
  assert.equal(await shown(), null, 'its form is open')
  await page.click(arrow)

  await page.click('#nodes')
  await page.waitForSelector('[data-nodes-row-name]')
  await page.click('[data-nodes-row-name]')
  for (const action of ['code', 'terminal']) {
    const button = `[data-nodes-path-open="${action}"]`
    await page.waitForSelector(`${button}[aria-disabled="true"]`)
    await check(button, await page.$eval(button, element => element.dataset.tooltipDetail))
  }
})

test('scrolling the control hides it; scrolling elsewhere does not', async () => {
  await page.hover('#in')
  assert.deepEqual(await shown(), ['Inside'])
  await page.$eval('#other', element => { element.scrollTop = 40 })
  await frames()
  assert.deepEqual(await shown(), ['Inside'])
  await page.$eval('#pane', element => { element.scrollTop = 10 })
  await frames()
  assert.equal(await shown(), null)
})

test('moving focus with the keyboard shows it; focus set by script and touch do not', async () => {
  await page.keyboard.press('Tab')
  await frames()
  assert.deepEqual(await shown(), ['Alpha'])
  await page.keyboard.press('Tab')
  await frames()
  assert.deepEqual(await shown(), ['BetaCtrlB', 'What it does'])
  await page.keyboard.press('Enter')
  assert.equal(await shown(), null)
  await page.$eval('#a', element => element.focus())
  await frames()
  assert.equal(await shown(), null)
  await page.touchscreen.tap(216, 216)
  await frames()
  assert.equal(await shown(), null)
})

test('it turns away from the window edge and shows above a modal dialog without being clipped', async () => {
  await page.hover('#edge')
  const box = await page.$eval(BUBBLE, element => { const { left, top, right, bottom } = element.getBoundingClientRect(); return { left, top, right, bottom, side: element.dataset.side } })
  assert.equal(box.side, 'bottom')
  assert.ok(box.left >= 0 && box.right <= 1000 && box.top >= 32, JSON.stringify(box))

  await page.$eval('dialog', element => element.showModal())
  await page.hover('#modal')
  assert.deepEqual(await shown(), ['In a dialog'])
  const over = await page.evaluate(selector => {
    const bubble = document.querySelector(selector), dialog = document.querySelector('dialog').getBoundingClientRect(), own = bubble.getBoundingClientRect()
    return { open: bubble.matches(':popover-open'), outside: own.top < dialog.top || own.left < dialog.left }
  }, BUBBLE)
  assert.deepEqual(over, { open: true, outside: true })
})
