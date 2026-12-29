import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { screenshotDir } from './screenshots.mjs'
import { catalog } from './i18nCatalog.mjs'
import { readdir, readFile } from 'node:fs/promises'
import { build } from './browserFixtureBundle.mjs'
import puppeteer from 'puppeteer-core'

const webui = new URL('..', import.meta.url).pathname
let browser, page, server, fixtureUrl
before(async () => {
  const assets = new URL('../dist/assets/', import.meta.url)
  const cssName = (await readdir(assets)).find(name => /^index-.*\.css$/.test(name))
  const css = await readFile(new URL(cssName, assets), 'utf8')
  const source = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import Chat from './src/components/Chat'
    import NodePicker from './src/components/NodePicker'
    import { InterleavedToolGroup } from './src/components/ToolTimelineItems'
    import { initializeThemeRuntime } from './src/theme/runtime'
    import { setLocalePreference } from './src/i18n'
    import { QuestionDockView } from './src/components/QuestionCard'
    import { ApprovalDecisionForm } from './src/components/ApprovalCard'
    import { activityRuleLabel } from './src/activity'
    import SessionRowContent from './src/components/SessionRowContent'
    import { refreshNodeDirectory, useNodeDirectory, useNodeDirectoryState } from './src/useNodeDirectory'
    import { setMasterNodeOffered, useMasterNodeOffered } from './src/masterNode'
    import { conversationResponse, conversationTail, createConversationStore, userRow } from './test/conversationFixture.mjs'
    function Directory() {
      React.useState(() => { setMasterNodeOffered(null); return null })
      const { reload, error, loaded, nodes } = useNodeDirectory()
      const offered = useMasterNodeOffered()
      window.reloadDirectory = reload
      return <span id="directory" data-offered={String(offered)} data-error={error ? 'yes' : 'no'} data-loaded={String(loaded)} data-nodes={nodes.map(node => node.id).join(',')} />
    }
    // Detailed Sidebar rows without master: a running tool places the Session only on a real Node.
    const placementRows = [
      { id: 'inline', currentNode: null, tool: { name: 'run_script', executionNode: 'master' } },
      { id: 'mcp', currentNode: 'box', tool: { name: 'search', executionNode: 'master' } },
      { id: 'folder', currentNode: null, tool: { name: 'read', executionNode: '@agent' } },
      { id: 'remote', currentNode: null, tool: { name: 'exec', executionNode: 'gpu' } },
    ]
    function PlacementRows() {
      React.useState(() => { setMasterNodeOffered(false); return null })
      return placementRows.map(row => <div key={row.id} data-row={row.id}><SessionRowContent title={row.id} detailedFields={{ node: true }} now={0}
        session={{ id: row.id, currentNode: row.currentNode, busy: true, runtimeState: { state: 'running', processing: true, tool: row.tool } }} /></div>)
    }
    const options = [{ id: 'box', label: 'box', online: true, selectable: true }]
    function Picker() {
      const [node, setNode] = React.useState(null)
      return <NodePicker sessionId="s" currentNode={node} disabled={false} onChangeNode={async id => setNode(id)} />
    }
    const messages = [{ role: 'user', parts: [{ text: 'Ready' }], __meta: { seq: 1, timestamp: 1 } }]
    const conversation = createConversationStore([userRow(1, 1, 'Ready')], { latestSeq: 1 })
    let processing = false, stopping = false
    const session = () => ({ id: 'fixture/status', busy: false, messageCount: 1, latestMessageSeq: 1, historyVersion: 1, runtimeState: { state: 'idle', processing, stopping } })
    const tail = () => conversationTail({ ...session() }, { latestUserInputAt: 1 })
    window.commands = []
    window.directoryFails = false
    window.fetch = async (url, init) => {
      url = String(url)
      if (init?.method === 'POST' && url.includes('/message')) {
        const { text, controlRequestId } = JSON.parse(init.body)
        window.commands.push(text)
        if (text === '/stop' && controlRequestId) queueMicrotask(() => {
          emit({type:'session-event', event:{type:'session-control-feedback', requestId:controlRequestId, feedback:{action:'stop', status:'accepted', message:'Accepted'}}})
          stopping = true
          emitState()
        })
        return Response.json({accepted:true})
      }
      if (url.endsWith('/nodes') && window.directoryFails) return Response.json({ error: 'unavailable' }, { status: 503 })
      if (url.includes('/history/conversation')) return conversationResponse(url, conversation, tail)
      return Response.json(url.includes('/history') ? { session: session(), messages, queuedMessages: [], queueLength: 0, historyVersion: 1 }
        : url.endsWith('/nodes') ? { nodes: options, masterNode: false } : url.includes('/models') ? { models: [] } : {})
    }
    class Socket {
      static CLOSED = 3
      static current
      constructor() { Socket.current = this; this.readyState = 0; this.conversation = null; this.technical = false; queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.emit({ type: 'connected' }) }) }
      close() { this.readyState = Socket.CLOSED }
      emit(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
      send(raw) { const payload = JSON.parse(raw); if (payload.type === 'set-subscriptions') queueMicrotask(() => {
        this.emit({ type: 'subscriptions-accepted', revision: payload.revision, sessionListResolutions: {}, sessionResolutions: { 'fixture/status': 'fixture/status' } })
        this.conversation = (payload.conversations || []).find(watch => watch.sessionId === 'fixture/status') || null
        this.technical = !!payload.sessionIds?.includes('fixture/status')
        if (this.technical) this.emit({ type: 'session-state', sessionId: 'fixture/status', session: session() })
        if (this.conversation) this.emit({ type: 'conversation-start', sessionId: 'fixture/status', projection: this.conversation.projection, state: session(), latestSeq: 1, historyVersion: 1 })
        this.emit({ type: 'subscriptions-applied', revision: payload.revision })
      }) }
    }
    window.WebSocket = Socket
    const emit = event => Socket.current.emit({ ...event, sessionId: 'fixture/status' })
    const emitState = () => {
      if (Socket.current?.conversation) Socket.current.emit({ type: 'conversation-patch', sessionId: 'fixture/status',
        projection: Socket.current.conversation.projection, state: session(), baseSeq: 1, latestSeq: 1, historyVersion: 1 })
      else emit({ type: 'session-state', session: session() })
    }
    window.setProcessing = value => {
      stopping = false
      processing = value
      emitState()
    }
    const root = createRoot(document.getElementById('root'))
    window.refreshTargets = refreshNodeDirectory
    window.targets = useNodeDirectoryState.getState
    window.showDirectory = () => root.render(<Directory />)
    if (location.search === '?picker') root.render(<Picker />)
    else if (location.search === '?directory') { window.directoryFails = true; root.render(<Directory />) }
    else if (location.search === '?rows') root.render(<PlacementRows />)
    else if (location.search.startsWith('?github=')) {
      const access = new URLSearchParams(location.search).get('github')
      const connection = { provider:'github', agent:'docs', accountId:'9', repositoryId:'31', fullName:'tidepool-labs/field-notes', access }
      const locale = new URLSearchParams(location.search).get('lang')
      const command = access === 'read' ? 'git fetch origin' : (access === 'pr' ? '' : 'git push origin HEAD:docs && ') + 'gh api --method POST repos/tidepool-labs/field-notes/pulls -f head=docs -f base=main -f title=Docs'
      const kinds = access === 'read' ? ['repository', 'command'] : ['command', 'repository']
      const choices = kinds.map(kind => ({ node:'sandbox', tool:'exec', connection, kind, command:kind === 'command' ? command : undefined }))
      const record = { id:'github', status:'pending', canDecide:true, tool:{source:'node',name:'exec',executionNode:'sandbox'}, workingDirectory:'checkout',
        args:{command}, facts:{connection}, approvers:[], rules:[], ruleOffer:{choices, agent:'docs',session:'docs/review'} }
      const item = { id:'github', sessionId:'docs/review', kind:'approval', waiting:true, record }
      initializeThemeRuntime()
      setLocalePreference(locale).then(() => root.render(<div className="mx-auto max-w-3xl p-3">
        <QuestionDockView items={[item]} approvalDock={{ lastView:{current:null} }} uncapped isMobile={innerWidth < 600} />
      </div>))
    }
    else if (location.search === '?ceiling') {
      const rule = { layer: 'ceiling', id: 'operator-exec', reason: 'Operator review of commands', effect: 'ask' }
      root.render(<><span id="activity-rule">{activityRuleLabel(rule)}</span><ApprovalDecisionForm sessionId="s" lastView={{current:null}} onDecide={async () => {}} record={{ id:'a', status:'pending', canDecide:true, tool:{source:'builtin',name:'exec'}, approvers:[], rules:[rule] }} /></>)
    } else if (location.search === '?path') {
      const path = 'docs/b.md'
      const msg = {role:'model',parts:[{functionCall:{id:'call',name:'read',args:{filePath:path}}}]}
      const nextMsg = {role:'tool',parts:[{functionResponse:{tool_use_id:'call',name:'read',response:{output:'ok'},__meta:{resolvedPaths:[{raw:path,resolved:'$fw_agentdir/docs/b.md',nodeId:'@agent'}]}}}]}
      root.render(<InterleavedToolGroup msg={msg} nextMsg={nextMsg} messageKeyPrefix="read" onOpenCodeFile={() => {throw new Error('Unexpected Code target')}} />)
    } else root.render(<Chat sessionId="fixture/status" canonicalSessionId="fixture/status" sessionDisplayName="Session" />)
  `
  const bundle = await build({ stdin: { contents: source, resolveDir: webui, sourcefile: 'hosted-session-controls.tsx', loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, define: { 'process.env.NODE_ENV': JSON.stringify('test') }, logLevel: 'silent' })
  server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><style>html,body,#root{margin:0;height:100%;overflow:hidden}.foxwarm-chat-root{height:100%}</style></head><body><div id="root"></div><script>${bundle.outputFiles[0].text}</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  fixtureUrl = `http://127.0.0.1:${server.address().port}`
  browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_E2E_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] })
  page = await browser.newPage()
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)) })

test('GitHub approval and remembered rule both name the repository and effective permissions', async () => {
  const shots = screenshotDir(import.meta.url)
  const approval = await browser.newPage()
  try {
    for (const mobile of [false, true]) {
      const locale = mobile ? 'zh-CN' : 'en'
      const copy = await catalog('approvals', locale)
      await approval.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: mobile ? 'dark' : 'light' }])
      await approval.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 960, height: 800 })
      for (const access of ['read', 'pr', 'push_pr']) {
        await approval.goto(`${fixtureUrl}/?github=${access}&lang=${locale}`)
        await approval.waitForSelector('[data-rule-add]:enabled')
        const capture = async stage => {
          if (shots) await approval.screenshot({ path: `${shots}/github-${access}-${locale}-${stage}.png`, fullPage: true })
        }
        await capture('approval')
        await approval.click('[data-rule-add]')
        await approval.waitForSelector('[data-rule-save]:enabled')
        for (const selector of ['[data-approval-github]', '[data-approval-rule-form]']) {
          const text = await approval.$eval(selector, element => element.textContent)
          assert.ok(text.includes('tidepool-labs/field-notes'))
          assert.ok(text.includes(copy.text(`approvals.github.${access}`)))
          assert.ok(!text.includes('Cloudflare'))
        }
        await capture('rule')
      }
    }
  } finally { await approval.close() }
})

test('a Session without a Node shows no selection and can be placed on a listed Node', async () => {
  await page.goto(fixtureUrl + '/?picker')
  const trigger = '.foxwarm-node-picker-trigger'
  await page.waitForSelector(trigger + '[aria-label="Execution node: none"]')
  await page.click(trigger)
  await page.waitForSelector('[data-node-option="box"]')
  assert.equal(await page.$$eval('[data-node-option]', rows => rows.length), 1)
  assert.equal(await page.$('[data-node-picker-popup] [aria-pressed="true"]'), null)
  await page.click('[data-node-option="box"]')
  await page.waitForSelector(trigger + '[aria-label="Execution node: box"]')
})

test('the picker waits for its first directory read before showing the remote Node status', async () => {
  await page.goto(fixtureUrl + '/?picker')
  const trigger = '.foxwarm-node-picker-trigger'
  await page.waitForSelector(trigger)
  await page.evaluate(async () => {
    const fetch = window.fetch
    window.fetch = async () => Response.json({ masterNode: false, nodes: [] })
    await window.refreshTargets()
    window.fetch = url => String(url).includes('/sessions/') ? fetch(url) : new Promise(resolve => {
      window.releaseDirectory = () => resolve(Response.json({ masterNode: false, nodes: [{ id: 'box', online: false }] }))
    })
  })
  await page.click(trigger)
  await page.waitForSelector('[data-node-option="box"]')
  await page.click('[data-node-option="box"]')
  await page.waitForFunction(() => !!window.releaseDirectory)
  assert.equal(await page.$eval(trigger, button => button.getAttribute('aria-label')), 'Execution node: box')
  await page.evaluate(() => window.releaseDirectory())
  await page.waitForSelector(trigger + '[aria-label*="Offline"]')
})

test('the picker uses Session-scoped availability for editor workspaces outside the directory', async () => {
  await page.goto(fixtureUrl + '/?picker')
  await page.evaluate(() => {
    window.connected = true
    window.fetch = async url => {
      const scoped = String(url).includes('/sessions/')
      if (scoped) window.scopedReads = (window.scopedReads || 0) + 1
      return Response.json({ masterNode: false, nodes: scoped && window.connected
        ? [{ id: 'acp-workspace/example', label: 'project', online: true, selectable: true }] : [] })
    }
  })
  const trigger = '.foxwarm-node-picker-trigger'
  await page.click(trigger)
  await page.waitForSelector('[data-node-option="acp-workspace/example"]')
  await page.click('[data-node-option="acp-workspace/example"]')
  await page.waitForFunction(() => window.scopedReads > 1)
  assert.equal(await page.$eval(trigger, button => button.dataset.nodeStatus), undefined)
  await page.evaluate(() => { window.connected = false; return window.refreshTargets() })
  await page.waitForSelector(trigger + '[data-node-status="problem"]')
  await page.evaluate(() => { window.connected = true; return window.refreshTargets() })
  await page.waitForSelector(trigger + ':not([data-node-status])')
})

test('Management waits for its first read and keeps a failed refresh local', async () => {
  await page.goto(fixtureUrl + '/?picker')
  await page.evaluate(async () => {
    await window.refreshTargets()
    window.fetch = () => new Promise(resolve => {
      window.releaseDirectory = () => resolve(Response.json({ error: 'unavailable' }, { status: 503 }))
    })
    window.showDirectory()
  })
  await page.waitForFunction(() => !!window.releaseDirectory)
  const initial = await page.$eval('#directory', el => [el.dataset.loaded, el.dataset.nodes])
  await page.evaluate(() => window.releaseDirectory())
  await page.waitForSelector('#directory[data-error="yes"]')
  assert.deepEqual(await page.evaluate(() => [window.targets().error, window.targets().nodes.map(node => node.id)]), ['', ['box']])
  assert.deepEqual(initial, ['false', ''])
})

test('an HTML gateway failure has a readable workbench directory error', async () => {
  await page.goto(fixtureUrl + '/?picker')
  const error = await page.evaluate(async () => {
    window.fetch = async () => new Response('<html>Gateway error</html>', { status: 502 })
    await window.refreshTargets()
    return window.targets().error
  })
  assert.equal(error, (await catalog('composer')).text('composer.node.loadFailed'))
})

test('a late workbench directory response cannot undo a newer Management read', async () => {
  await page.goto(fixtureUrl + '/?directory')
  await page.waitForSelector('#directory[data-error="yes"]')
  const targets = await page.evaluate(async () => {
    const fetch = window.fetch
    let release
    window.fetch = () => new Promise(resolve => { release = resolve })
    const pending = window.refreshTargets()
    window.fetch = fetch
    window.directoryFails = false
    await window.reloadDirectory()
    release(Response.json({ masterNode: true, nodes: [] }))
    return (await pending).map(node => node.id)
  })
  assert.deepEqual(targets, ['box'])
  await page.waitForSelector('#directory[data-offered="false"][data-error="no"]')
})

test('a Management directory read records whether master exists; a failed one leaves it as it was', async () => {
  await page.goto(fixtureUrl + '/?directory')
  await page.waitForSelector('#directory[data-error="yes"]')
  assert.equal(await page.$eval('#directory', el => el.dataset.offered), 'null')
  await page.evaluate(() => { window.directoryFails = false; return window.reloadDirectory() })
  await page.waitForSelector('#directory[data-offered="false"][data-error="no"]')
  await page.evaluate(() => { window.directoryFails = true; return window.reloadDirectory() })
  await page.waitForSelector('#directory[data-error="yes"]')
  assert.equal(await page.$eval('#directory', el => el.dataset.offered), 'false')
})

test('without master a detailed Sidebar row names only a real running Node, else the Session Node', async () => {
  await page.goto(fixtureUrl + '/?rows')
  await page.waitForSelector('[data-row="remote"] [data-session-field="node"]')
  const fields = await page.$$eval('[data-row]', rows => Object.fromEntries(rows.map(row => [row.dataset.row, row.querySelector('[data-session-field="node"]')?.textContent ?? null])))
  assert.deepEqual(fields, { inline: null, mcp: 'box', folder: null, remote: 'gpu' })
})

test('an Agent-relative path with no master stays plain in the expanded tool row', async () => {
  await page.goto(fixtureUrl + '/?path')
  await page.waitForSelector('.foxwarm-tool-header-toggle')
  await page.click('.foxwarm-tool-header-toggle')
  await page.waitForSelector('.foxwarm-tool-call-args')
  assert.equal(await page.$eval('.foxwarm-tool-code-path', el => el.textContent), 'docs/b.md')
  assert.equal(await page.$('.foxwarm-tool-call-args a.foxwarm-code-link'), null)
  assert.doesNotMatch(await page.$eval('#root', el => el.textContent), /@agent/)
})

test('the approval form and activity name the operator restriction', async () => {
  await page.goto(fixtureUrl + '/?ceiling')
  await page.waitForSelector('[data-approval-form="a"]')
  assert.match(await page.$eval('[data-approval-form]', el => el.textContent), /Rule operator-exec · operator restriction — Operator review of commands/)
  assert.match(await page.$eval('#activity-rule', el => el.textContent), /Operator restriction · operator-exec · Ask for approval/)
})

test('the composer can stop a processor waiting for busy-turn admission', async () => {
  await page.goto(fixtureUrl)
  await page.waitForFunction(() => document.querySelector('[data-chat-timeline="committed"]')?.textContent.includes('Ready'))
  await page.evaluate(() => window.setProcessing(true))
  await page.waitForSelector('button[aria-label="Stop session"]:not([disabled])')
  await page.click('button[aria-label="Stop session"]')
  await page.waitForFunction(() => window.commands.includes('/stop'))
  await page.evaluate(() => window.setProcessing(false))
  await page.waitForSelector('[data-composer-action="send"][disabled]')
})
