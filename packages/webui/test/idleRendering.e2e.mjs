import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import puppeteer from 'puppeteer-core'

const source = `
  import React, { memo } from 'react'
  import { createRoot } from 'react-dom/client'
  import { flushSync } from 'react-dom'
  import WorkbenchChat from './src/components/WorkbenchChat'
  import { RunningDuration } from './src/components/SystemShared'
  import { useSessionSearch } from './src/globalSearch'

  const root = createRoot(document.querySelector('#root'))
  const render = node => flushSync(() => root.render(node))
  window.renderChat = (sessions, label, changes) => {
    const names = sessions.names
    render(<WorkbenchChat sessionId="fixture/main" sessionNames={names} nodeTargets={window.nodes ??= []}
      onOpenSession={id => { window.opened = [label, id] }}
      resolveSessionName={id => names[id]}
      briefActions={{ openPane: () => {} }}
      nodeLaunch={{ resolveNode: () => undefined, onOpenCode: () => { window.opened = [label, 'code'] }, onOpenTerminal: () => {} }}
      sessionPanel={{ onOpenSession: () => {}, resolveSession: id => ({ id, displayName: names[id] }) }}
      {...changes} />)
  }
  window.parents = 0
  const Parent = () => { window.parents += 1; return <RunningDuration since={Date.now() - 5000} format={duration => 'for ' + duration} /> }
  window.renderDuration = () => render(<Parent />)
  window.requests = []
  window.fetch = async input => { window.requests.push(String(input)); return Response.json({ sessions: [{ id: 'found' }], total: 1 }) }
  const Search = ({ visible }) => <p>{useSessionSearch('found', 8, 8, {}, visible).page?.sessions.length ?? 'none'}</p>
  window.renderSearch = visible => render(<Search visible={visible} />)
`
// Stands in for Chat with its memo: counts renders and keeps what it was given.
const chat = `
  import React, { memo } from 'react'
  export default memo(function Chat(props) { window.chats = (window.chats || 0) + 1; window.chat = props; return <p>{props.resolveSessionName('fixture/parent')}</p> })
`
let browser, bundle
before(async () => {
  const webui = fileURLToPath(new URL('..', import.meta.url))
  bundle = (await build({
    stdin: { contents: source, resolveDir: webui, loader: 'tsx' }, bundle: true, format: 'iife', write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"test"', 'import.meta.env': '{}' }, loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' }, logLevel: 'silent',
    plugins: [{ name: 'chat', setup(context) {
      context.onResolve({ filter: /^\.\/Chat$/ }, () => ({ path: 'chat', namespace: 'fixture' }))
      context.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: chat, loader: 'tsx', resolveDir: webui }))
    } }],
  })).outputFiles[0].text
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
})
after(async () => { await browser?.close() })

async function open() {
  const page = await browser.newPage()
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: bundle })
  return page
}

test('a change in another Session leaves the open Chat alone, and its handlers stay current', async () => {
  const page = await open()
  const result = await page.evaluate(() => {
    const names = { 'fixture/parent': 'Parent' }
    window.renderChat({ names }, 'first')
    for (let index = 0; index < 20; index += 1) window.renderChat({ names }, 'latest')
    const quiet = window.chats
    window.chat.onOpenSession('other')
    const opened = window.opened
    window.chat.nodeLaunch.onOpenCode()
    const code = window.opened
    window.renderChat({ names: { 'fixture/parent': 'Renamed' } }, 'latest')
    const renamed = [window.chats, document.querySelector('p').textContent, window.chat.sessionPanel.resolveSession('fixture/parent').displayName]
    const offered = 'onOpenCode' in window.chat && !!window.chat.onOpenCode
    window.renderChat({ names: { 'fixture/parent': 'Renamed' } }, 'latest', { onOpenCode: () => {}, sessionPanel: undefined })
    return { quiet, opened, code, renamed, offered, now: !!window.chat.onOpenCode, panel: !!window.chat.sessionPanel }
  })
  assert.deepEqual(result, { quiet: 1, opened: ['latest', 'other'], code: ['latest', 'code'], renamed: [2, 'Renamed', 'Renamed'], offered: false, now: true, panel: false })
  await page.close()
})

test('a running duration counts without rendering what is around it', async () => {
  const page = await open()
  await page.evaluate(() => window.renderDuration())
  const before = await page.$eval('span', element => element.textContent)
  await page.waitForFunction(before => document.querySelector('span').textContent !== before, { timeout: 5000 }, before)
  assert.match(before, /^for /)
  assert.equal(await page.evaluate(() => window.parents), 1)
  await page.close()
})

test('a hidden Search tab reads Sessions only once it shows, and keeps its rows when hidden again', async () => {
  const page = await open()
  await page.evaluate(() => window.renderSearch(false))
  await new Promise(done => setTimeout(done, 400))
  assert.deepEqual(await page.evaluate(() => window.requests), [])
  await page.evaluate(() => window.renderSearch(true))
  await page.waitForFunction(() => document.querySelector('p').textContent === '1')
  await page.evaluate(() => window.renderSearch(false))
  assert.equal(await page.$eval('p', element => element.textContent), '1')
  assert.equal(await page.evaluate(() => window.requests.length), 1)
  await page.close()
})
