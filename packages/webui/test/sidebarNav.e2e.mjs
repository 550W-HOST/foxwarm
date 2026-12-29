import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir, readFile } from 'node:fs/promises'
import puppeteer from 'puppeteer-core'
import { build } from './browserFixtureBundle.mjs'
import { webuiReactAliases } from './reactRendererAliases.mjs'

// The Sidebar's navigation row at several widths: the running-terminal count on Nodes carries a
// terminal icon, says what it counts, and is never cut.
const webui = new URL('..', import.meta.url).pathname
let browser, page, server

before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  assert.ok(cssName, 'build packages/webui before running the Sidebar navigation browser test')
  const bundle = await build({
    absWorkingDir: webui, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', jsx: 'automatic', write: false, logLevel: 'silent', alias: webuiReactAliases,
    stdin: { loader: 'tsx', resolveDir: webui, contents: `
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import { LayoutDashboard, Lightbulb, Server } from 'lucide-react'
      import { SidebarNavRow } from './src/components/SidebarNav'
      import { RunningTerminalCount } from './src/components/TerminalList'
      import { initializeThemeRuntime } from './src/theme'
      import { t } from './src/i18n'
      import { installTooltips } from './src/tooltip'
      initializeThemeRuntime(); installTooltips()
      const root = createRoot(document.getElementById('root')), onClick = () => {}
      window.show = (width, count) => flushSync(() => root.render(<div style={{ width, paddingTop: 80 }}><SidebarNavRow entries={[
        { key: 'management', icon: LayoutDashboard, label: t('sidebar.nav.management'), onClick },
        { key: 'proposals', icon: Lightbulb, label: t('sidebar.nav.proposals'), onClick },
        { key: 'nodes', icon: Server, label: t('sidebar.nav.nodes'), onClick, popup: { open: false }, trailing: <RunningTerminalCount terminals={Array(count).fill({})} icon />,
          detail: count ? t('nodes.terminals.count', { count }) : undefined },
      ]} /></div>))
    ` },
  })
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
  server = createServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><meta charset="utf-8"><div id="root"></div>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  await page.addStyleTag({ content: await readFile(new URL(cssName, assets), 'utf8') })
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
})
after(async () => { await browser?.close(); server?.close() })

const NODES = '[data-sidebar-nav="nodes"]'
const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
async function show(width, count) {
  await page.mouse.move(700, 500)
  await page.evaluate((width, count) => window.show(width, count), width, count)
  await frames()
  await page.hover(NODES)
  if (count) await page.waitForSelector('[data-tooltip-bubble]')
  else await frames()
  const state = await page.evaluate(selector => {
    const buttons = [...document.querySelectorAll('[data-sidebar-nav]')], badge = document.querySelector(`${selector} [data-running-terminal-count]`)
    return {
      mode: document.querySelector('[data-sidebar-nav-list]').dataset.sidebarNavLabels ?? 'icons', icon: !!badge?.querySelector('svg'), number: badge?.querySelector('span')?.textContent,
      cut: buttons.some(button => { const box = button.getBoundingClientRect(); return [...button.children].some(child => { const own = child.getBoundingClientRect(); return own.left < box.left || own.right > box.right }) }),
      tip: [...document.querySelector('[data-tooltip-bubble]')?.children ?? []].map(line => line.innerText.trim()),
    }
  }, NODES)
  const { name, description } = await page.accessibility.snapshot({ root: await page.$(NODES), interestingOnly: false })
  return { ...state, name, description }
}

test('the running-terminal count has its icon and says what it counts, with and without labels', async () => {
  const wide = await show(396, 12)
  assert.deepEqual(wide, { mode: 'full', icon: true, number: '12', cut: false, tip: ['12 running terminals'], name: 'Nodes 12 running terminals', description: undefined })
  const narrow = await show(154, 12)
  assert.deepEqual(narrow, { mode: 'icons', icon: true, number: '12', cut: false, tip: ['Nodes', '12 running terminals'], name: 'Nodes', description: '12 running terminals' })
  const none = await show(396, 0)
  assert.deepEqual([none.icon, none.number, none.tip, none.name], [false, undefined, [], 'Nodes'])
})

test('a count never cuts the row at any Sidebar width', async () => {
  for (let width = 154; width <= 396; width += 11) for (const count of [1, 12]) assert.equal((await show(width, count)).cut, false, `${count} at ${width}px`)
})
