import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { catalog } from './i18nCatalog.mjs'
import { responsesSystemPrompt } from './ctlModelCalls.mjs'
import { chooseManagementSection, until } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

export async function showAgentPrompt(page) {
  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'agents')
  await page.waitForSelector('[data-architecture-agent-id="main"]', { visible: true })
  await page.click('[data-architecture-agent-id="main"]')
  await page.click('[data-agent-tab="prompt"]')
  await page.waitForSelector('[data-prompt-file="MEMORY.md"]', { visible: true })
}

export async function openPromptMemory(page, hosted) {
  // A memory file opens in the file viewer, read through the same file routes; Open in Code
  // takes it to the workbench for editing.
  await page.click('[data-prompt-file="MEMORY.md"]')
  await page.waitForSelector('[data-file-viewer] [data-file-viewer-rendered]', { visible: true })
  await page.click('[data-file-viewer] [data-file-viewer-open-in-code]')
  await page.waitForSelector('[data-file-viewer]', { hidden: true })
  const frame = await until(() => page.frames().find(frame => {
    const url = new URL(frame.url() || 'about:blank')
    return url.pathname.endsWith('/vscode-web/') && (hosted ? url.searchParams.has('agentFiles') : url.searchParams.get('nodeId') === 'master')
  }), 'the memory file workbench')
  await frame.waitForFunction(() => [...document.querySelectorAll('.editor-group-container .tab.active')].some(tab => tab.textContent.includes('MEMORY.md')), { timeout: 60_000 })
  await frame.waitForSelector('.editor-instance .view-lines', { visible: true })
  // Open-file ends by focusing the item in Explorer. Its editor and tree row are visible
  // earlier; typing then can race that last focus change.
  await frame.waitForFunction(() => {
    const list = document.activeElement
    return list?.closest('.explorer-folders-view') && [...list.querySelectorAll('.monaco-list-row.focused')].some(row => row.textContent.includes('MEMORY.md'))
  })
  return frame
}

/**
 * Management › Agents › Skills on a hosted tenant with no skills of its own: the empty groups, a
 * bundled skill's read-only view, and New skill in Shared and in the Agent, each written to the
 * Agent store through Code and opened in the Agent files workbench.
 */
export async function checkHostedAgentSkills(page, api) {
  const showSkills = async () => {
    await page.click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'agents')
    await page.waitForSelector('[data-architecture-agent-id="main"]', { visible: true })
    await page.click('[data-architecture-agent-id="main"]')
    await page.click('[data-agent-tab="skills"]')
    await page.waitForSelector('[data-skill-layers]', { visible: true })
  }
  const groupNames = selector => page.$$eval(`[data-skill-group="${selector}"] [data-skill-name]`, rows => rows.map(row => row.dataset.skillName))
  const before = (await api('GET', '/api/agents/main/skills')).body
  assert.deepEqual([before.local.exists, before.shared.exists], [false, false])
  assert.deepEqual([before.local.workspace, before.shared.workspace], [{ agentFiles: true, path: '/main' }, { agentFiles: true, path: '/@skills' }])
  await showSkills()
  assert.deepEqual(await page.$$eval('[data-skill-group]', groups => groups.map(group => group.dataset.skillGroup)), ['own', 'shared', 'builtIn'])
  assert.equal((await page.$$('[data-skill-group="own"] [data-skill-empty], [data-skill-group="shared"] [data-skill-empty]')).length, 2)
  assert.equal(await page.$('[data-skill-folder]'), null)
  const builtIn = (await groupNames('builtIn'))[0]
  assert(builtIn, 'the hosted catalog lists bundled skills')
  assert.equal(await page.$('[data-skill-group="builtIn"] [data-skill-open]'), null)

  const view = page.waitForResponse(res => new URL(res.url()).pathname.endsWith('/api/agents/main/skills/global'))
  await page.click(`[data-skill-group="builtIn"] [data-skill-name="${builtIn}"] [data-skill-view]`)
  assert((await view).ok())
  await page.waitForFunction(name => document.querySelector('[data-file-viewer]')?.textContent.includes(`name: ${name}`), {}, builtIn)
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-file-viewer]', { hidden: true })

  const create = async (trigger, name, file) => {
    await page.click(trigger)
    await page.waitForSelector('[data-new-skill-dialog]', { visible: true })
    await page.type('[data-new-skill-name]', name)
    const written = page.waitForResponse(res => res.request().method() === 'PUT' && new URL(res.url()).searchParams.get('agentFiles') === file)
    await page.click('[data-new-skill-create]')
    assert((await written).ok())
    const active = await page.waitForSelector('[data-workbench-content-tab="vscode-web:@agent"]:not([inert]) iframe', { visible: true })
    const frame = await active.contentFrame()
    await frame.waitForFunction(() => [...document.querySelectorAll('.editor-group-container .tab.active')].some(tab => tab.textContent.includes('SKILL.md')), { timeout: 60_000 })
    // The editor shows this skill's file, not the SKILL.md opened before it.
    await frame.waitForFunction(line => [...document.querySelectorAll('.editor-instance .view-lines')].some(lines => lines.textContent.replace(/\u00a0/g, ' ').includes(line)), { timeout: 30_000 }, `name: "${name}"`)
    const text = await page.evaluate(async path => (await fetch(`api/vscode-web/fs/read-file?${new URLSearchParams({ agentFiles: path })}`)).text(), file)
    assert.match(text, new RegExp(`^---\\nname: "${name}"\\ndescription: .+\\n---\\n`))
  }
  await create('[data-skill-group="shared"] [data-skill-group-new]', 'team-handbook', '/@skills/team-handbook/SKILL.md')
  await showSkills()
  // An empty own group has no second New skill; the one above the groups creates in it.
  await create('[data-skill-new]', 'checklist', '/main/skills/checklist/SKILL.md')

  const after = (await api('GET', '/api/agents/main/skills')).body
  assert.deepEqual([after.local.exists, after.shared.exists], [true, true])
  await showSkills()
  // The list is read again when the section shows.
  await page.waitForSelector('[data-skill-group="own"] [data-skill-name="checklist"]')
  assert.deepEqual(await groupNames('own'), ['checklist'])
  assert.deepEqual(await groupNames('shared'), ['team-handbook'])
  assert.equal((await page.$$('[data-skill-folder]')).length, 2)
  const screenshots = process.env.FOXWARM_TEST_ARTIFACT_DIR
  if (screenshots) await page.screenshot({ path: join(screenshots, 'agent-skills-hosted.png'), captureBeyondViewport: false })
}

export async function checkHostedAgentFiles(page, api, env) {
  const marker = 'Remember the blue notebook.'
  // The authenticated filesystem protocol preserves bytes and store path spelling. Browser
  // writes and Agent tools share the tenant limit, including through the non-owner front.
  await page.evaluate(async () => {
    const fs = async (operation, path, method = 'GET', data, expected = 200) => {
      const query = new URLSearchParams({ agentFiles: path, create: '1', overwrite: '0' })
      const response = await fetch(`api/vscode-web/fs/${operation}?${query}`, {
        method, ...(data === undefined ? {} : data instanceof Uint8Array ? { body: data }
          : { body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }),
      })
      if (response.status !== expected) throw new Error(`${operation} ${path}: ${response.status}: ${await response.text()}`)
      return response
    }
    await fs('create-directory', '/main/docs', 'POST', {})
    await fs('create-directory', '/main/docs/notes', 'POST', {})
    await fs('write-file', '/main/docs/notes/%2F #.bin', 'PUT', Uint8Array.of(0, 128, 255))
    await fs('rename', '/main/docs/notes/%2F #.bin', 'POST', { newPath: '/main/docs/notes/file.bin' })
    await fs('rename', '/main/docs/notes', 'POST', { newPath: '/main/docs/archive' })
    const read = await fs('read-file', '/main/docs/archive/file.bin')
    if (String(new Uint8Array(await read.arrayBuffer())) !== '0,128,255') throw new Error('The renamed file changed.')
    await fs('write-file', '/main/docs/too-large', 'PUT', new Uint8Array(65537), 413)
    await fs('stat', '/main/docs/too-large', 'GET', undefined, 404)
    await fs('write-file', '/main/docs/../outside', 'PUT', Uint8Array.of(0), 400)
    await fs('delete', '/main', 'POST', { recursive: true }, 403)
    await fs('delete', '/main/docs/archive', 'POST', { recursive: true })
    const listing = await (await fs('read-directory', '/main/docs')).json()
    if (listing.entries.length) throw new Error('The deleted tree remains.')
  })
  const observations = []
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const last = body.input?.filter(row => row.role === 'user').at(-1)
    const key = /memory-check:(before|read|new)/.exec(JSON.stringify(last))?.[1]
    const receipt = body.input?.find(row => row.type === 'function_call_output' && row.call_id === 'read-memory')
    const read = body.tools?.length && key === 'read' && !receipt
    if (key && body.tools?.length) observations.push({ key, prompt: responsesSystemPrompt(body), receipt })
    const output = read
      ? [{ type: 'function_call', call_id: 'read-memory', name: 'ctl', arguments: JSON.stringify({ command: 'memory read MEMORY.md' }) }]
      : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done-' + key }] }]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ type: 'response.completed', response: { output } }) + '\n\n')
  })
  model.listen(0, '127.0.0.1'); await once(model, 'listening')
  try {
    const models = { default: 'mock/wire', providers: { mock: { providerType: 'openai-responses', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:' + model.address().port, models: ['wire'] } } }
    assert.equal((await api('POST', '/api/setup/models', { yaml: JSON.stringify(models) })).status, 200)
    const turn = async (id, key) => {
      if (key !== 'read') assert.equal((await api('POST', '/api/sessions', { agentId: 'main', sessionId: id })).status, 200)
      assert.equal((await api('POST', `/api/sessions/${id}/message`, { text: 'memory-check:' + key })).status, 202)
      await until(async () => {
        const h = (await api('GET', `/api/sessions/${id}/history`)).body
        return !h.session?.busy && h.messages?.some(row => row.parts?.some(part => part.text === 'done-' + key))
      }, 'model turn ' + key)
    }
    await turn('memory-existing', 'before')
    const before = observations.find(row => row.key === 'before').prompt
    assert(before && !before.includes(marker))
    for (const locale of ['en', 'zh-CN']) {
      if (locale === 'zh-CN') {
        await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
        await page.reload(); await waitForWebUiReady(page)
      }
      await showAgentPrompt(page)
      assert.equal(await page.evaluate(() => document.documentElement.lang), locale)
      const composer = await catalog('composer', locale)
      assert((await page.$eval('[data-system-section="agents"]', e => e.textContent)).includes(composer.text('composer.node.none')))
      const screenshots = process.env.FOXWARM_TEST_ARTIFACT_DIR
      if (screenshots) await page.screenshot({ path: join(screenshots, `agent-prompt-${locale}.png`) })
      const frame = await openPromptMemory(page, true)
      if (locale === 'en') {
        await frame.click('.editor-instance .view-lines')
        await page.keyboard.down('Control'); await page.keyboard.press('End'); await page.keyboard.up('Control')
        await page.keyboard.press('Enter'); await page.keyboard.type(marker)
        const saved = page.waitForResponse(res => res.request().method() === 'PUT' && new URL(res.url()).searchParams.get('agentFiles') === '/main/memory/MEMORY.md')
        await page.keyboard.down('Control'); await page.keyboard.press('S'); await page.keyboard.up('Control')
        assert((await saved).ok())
        await turn('memory-existing', 'read'); await turn('memory-new', 'new')
        const reads = observations.filter(row => row.key === 'read')
        assert(reads.every(row => row.prompt === before), 'existing Session keeps the exact prompt prefix')
        assert(reads.some(row => JSON.stringify(row.receipt || '').includes(marker)), 'ctl memory read returned: ' + JSON.stringify(reads.map(row => row.receipt)))
        assert(observations.find(row => row.key === 'new').prompt.includes(marker), 'new Session builds its prompt from the edit')
      }
      if (screenshots) await page.screenshot({ path: join(screenshots, `agent-files-${locale}.png`) })
    }
    const stored = JSON.parse((await env.sql("SELECT text FROM state_documents WHERE name='code-workspaces'"))[0][0])
    assert(JSON.parse(stored.workspaces['@agent'].text).folders.some(folder => folder.uri === 'foxwarm://agent-files/main'))
    await showAgentPrompt(page)
    // Pause only the catalog and the target read. Code is still restoring workspace files
    // here; a page-wide interceptor would also take ownership of those in-flight requests.
    const origin = new URL(page.url()).origin
    const registryUrl = `${origin}/api/agents`
    const readQuery = new URLSearchParams({ agentFiles: '/00_SYSTEM.local.md' })
    const readUrl = `${origin}/api/vscode-web/fs/read-file?${readQuery}`
    const faults = await page.createCDPSession()
    let refused = false
    faults.on('Fetch.requestPaused', ({ requestId, request }) => {
      // A catalog refresh may stay pending until the newly created file is open.
      if (request.url === registryUrl && request.method === 'GET') return
      if (!refused && request.url === readUrl && request.method === 'GET') {
        refused = true
        return faults.send('Fetch.fulfillRequest', { requestId, responseCode: 429,
          responseHeaders: [{ name: 'Retry-After', value: '1' }, { name: 'Content-Type', value: 'application/json' }],
          body: Buffer.from('{"error":"Too many requests."}').toString('base64'),
        })
      }
      return faults.send('Fetch.continueRequest', { requestId })
    })
    await faults.send('Fetch.enable', { patterns: [{ urlPattern: registryUrl }, { urlPattern: readUrl }] })
    try {
      const creation = page.waitForResponse(res => res.request().method() === 'PUT' && new URL(res.url()).searchParams.get('agentFiles') === '/00_SYSTEM.local.md')
      await page.click('[data-prompt-installation-create]')
      const created = await creation
      assert(created.ok(), await created.text())
      const active = await page.waitForSelector('[data-workbench-content-tab="vscode-web:@agent"]:not([inert]) iframe', { visible: true })
      const frame = await active.contentFrame()
      await frame.waitForFunction(() => [...document.querySelectorAll('.editor-group-container .tab.active')].some(tab => tab.textContent.includes('00_SYSTEM.local.md'))).catch(async error => {
        console.error('Installation file open:', { refusedFirstRead: refused, workbench: await frame.evaluate(() => document.querySelector('.monaco-workbench')?.innerText.slice(-2000)) })
        throw error
      })
      assert(refused, 'exercised an admission refusal on the installation file read')
    } finally {
      await faults.send('Fetch.disable')
      await faults.detach()
    }
    assert.equal((await api('GET', '/api/agents')).body.prompt.installation.exists, true)
  } finally { model.closeAllConnections(); await new Promise(done => model.close(done)) }
}
