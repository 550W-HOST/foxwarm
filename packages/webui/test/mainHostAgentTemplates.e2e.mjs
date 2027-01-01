// New agent from a purpose template with an owned Main: what is missing is named with a way to set
// it up, the form asks only what the template can't answer, and Create makes the Agent with the
// template's memory and permissions, its timer only when chosen, and leaves the first message unsent.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { catalog } from './i18nCatalog.mjs'
import { chooseSelectOption } from './selectDriver.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { join } from 'node:path'
import { chooseManagementSection, createHostFixture, until } from './mainHostFixture.mjs'

const options = { env: {} }
const host = await createHostFixture('agent-templates', options)
// `~` in a typed folder is this account's home directory.
const home = options.env.HOME = join(host.data, 'home')
const texts = await catalog('agentCreation')
const rules = JSON.parse(await readFile(new URL('../../../skills/agent-management/references/memory-templates/restricted-worker.rules.json', import.meta.url), 'utf8'))
let page

const visible = selector => page.waitForSelector(selector, { visible: true })
const press = async selector => { await visible(selector); await page.focus(selector); await page.click(selector) }
const timers = async () => (await host.api('GET', '/api/timers')).body.timers
const agent = async id => (await host.api('GET', '/api/agents')).body.agents.find(row => row.id === id)
const memoryOf = id => readFile(join(host.data, `agents/${id}/memory/MEMORY.md`), 'utf8')
const value = selector => page.$eval(selector, input => input.value)
const text = selector => page.$eval(selector, element => element.textContent)
const isOpen = selector => page.$eval(selector, element => element.open)
const create = () => press('form[role="dialog"] button[type="submit"]')
const alert = () => page.waitForSelector('form[role="dialog"] [role="alert"]').then(element => element.evaluate(node => node.textContent))
const more = async () => { if (!await isOpen('[data-agent-template-more]')) await press('[data-agent-template-more] > summary') }
/** Opens the form of a template, ready to be filled in. */
async function start(template) {
  await choose(template)
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-fields]')
}
async function discard() {
  await page.keyboard.press('Escape')
  await press('[data-confirm-dialog-confirm]')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
}
/** Another page whose Node directory lists these Nodes. */
const withNodes = (nodes, run) => withDirectory(() => ({ nodes, masterNode: true }), run)
/** Another page whose Node directory is what `answer` returns; without one it fails. */
async function withDirectory(answer, run) {
  const other = await page.browser().newPage(), main = page
  await other.setViewport({ width: 1440, height: 900 })
  await other.setRequestInterception(true)
  other.on('request', async request => {
    if (new URL(request.url()).pathname !== '/api/nodes' || request.method() !== 'GET') return request.continue()
    const directory = await answer()
    await request.respond(directory ? { contentType: 'application/json', body: JSON.stringify(directory) } : { status: 503, contentType: 'application/json', body: '{"error":"Not now."}' }).catch(() => {})
  })
  await other.goto(host.origin)
  await waitForWebUiReady(other)
  page = other
  try { await run() } finally { page = main; await other.close(); await main.bringToFront() }
}
const cliNode = (id, online = true) => ({ id, type: 'cli-node', displayName: id, online, services: { 'vscode-fs': 1 } })
const composer = () => page.evaluate(() => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')].find(editor => editor.getClientRects().length)?.textContent || '')

async function choose(template) {
  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'agents')
  await press('[data-management-actions] button[aria-haspopup="dialog"]')
  await press(`[data-agent-template="${template}"]`)
  await visible(`[data-agent-template-detail="${template}"]`)
}

before(async () => {
  await mkdir(home, { recursive: true })
  // The installation's own templates: one like a built-in one, one that can't be read.
  const shared = join(host.data, 'agents/@skills/agent-templates')
  await mkdir(join(shared, 'broken'), { recursive: true })
  await cp(new URL('../../../skills/agent-management/references/agent-templates/topic-watch', import.meta.url), join(shared, 'topic-watch'), { recursive: true })
  await writeFile(join(shared, 'topic-watch/en.md'), (await readFile(join(shared, 'topic-watch/en.md'), 'utf8')).replace(/^name: .*$/m, 'name: Release watch'))
  await writeFile(join(shared, 'topic-watch/template.json'), (await readFile(join(shared, 'topic-watch/template.json'), 'utf8')).replace('"newspaper"', '"git-pull-request"'))
  await writeFile(join(shared, 'broken/template.json'), '{"permissions":"everything"}')
  await writeFile(join(shared, 'broken/en.md'), '---\nname: Broken\n---\n# Broken\n')
  await mkdir(join(shared, 'schedule'))
  for (const name of ['template.json', 'en.md']) await writeFile(join(shared, 'schedule', name), (await readFile(join(shared, 'topic-watch', name), 'utf8')).replace('30 8 * * 1-5', 'weekdays'))
  await host.start()
  await host.save('default: local/model-a\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic-key\n    models: [model-a]\n')
  await host.api('POST', '/api/webui/settings', { mode: 'full' })
  page = await host.openApp()
  await page.setViewport({ width: 1440, height: 900 })
})
after(() => host.cleanup())

test('Project lead comes first and needs only a name', async () => {
  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'agents')
  await press('[data-management-actions] button[aria-haspopup="dialog"]')
  // Shown without choosing anything.
  await visible('[data-agent-template-detail="project-lead"]')
  assert.equal(await page.$eval('[data-agent-template]', row => row.dataset.agentTemplate), 'project-lead')
  assert.equal(await page.$('[data-agent-template-detail] [data-agent-template-need]'), null)
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-name]')
  // The questions come first; with one machine there is none about it, and the rest is folded.
  assert.deepEqual(await page.$$eval('[data-agent-template-fields] :is(input, textarea, [role="combobox"])', fields => fields.filter(field => field.checkVisibility()).map(field => Object.keys(field.dataset)[0])), ['agentTemplateName', 'agentDefaultCwd', 'agentTemplateAnswer'])
  assert.equal(await page.$('[data-agent-default-node]'), null)
  assert.equal(await page.$('[data-permission-node-warning]'), null)
  assert.equal(await page.$('[data-agent-memory-choice]'), null)
  assert.equal(await text('[data-agent-template-ability]'), texts.text('agentCreation.ability.all', { place: texts.text('agentCreation.place.master') }))
  await create()
  assert.match(await alert(), /Project name/)
  await page.waitForFunction(() => document.activeElement?.matches('[data-agent-template-name][aria-invalid="true"]'))
  await page.keyboard.type('Recipes 菜谱')
  assert.equal(await page.$('form[role="dialog"] [role="alert"]'), null)
  await create()
  await until(async () => (await composer()).startsWith('Let\'s talk about the project “Recipes 菜谱”'), 'the first message')
  await visible('[data-chat-prepared]')
  // The Session is listed under the project's name before its first message.
  await until(() => page.$eval('[data-session-id="recipes/main"] [data-session-title]', title => title.textContent.trim()).then(title => title === 'Recipes 菜谱', () => false), 'the project in the Sidebar')
  const created = await agent('recipes')
  assert.deepEqual([created.displayName, created.rules ?? [], created.defaultCwd ?? null, created.defaultNode ?? null], ['Recipes 菜谱', [], null, null])
  assert.match(await memoryOf('recipes'), /^# Project lead\n[\s\S]*\n## This project\n\nName: Recipes 菜谱\n\n## Project directory\n/)
  // The hint outlives a reload, as the draft does.
  await page.reload()
  await visible('[data-chat-prepared]')
  await waitForWebUiReady(page)
})

test('a second project gets its own name and ID, also after one with that ID was deleted', async () => {
  for (const [name, id, displayName] of [['菜谱', 'project-lead', '菜谱'], ['菜谱', 'project-lead-2', '菜谱 2']]) {
    await start('project-lead')
    await page.type('[data-agent-template-name]', name)
    await more()
    assert.deepEqual([await value('[data-agent-id]'), await value('[data-agent-display-name]')], [id, displayName])
    await create()
    await until(() => agent(id), id)
    await page.waitForSelector('form[role="dialog"]', { hidden: true })
    assert.equal((await agent(id)).displayName, displayName)
  }
  assert.equal((await host.api('DELETE', '/api/agents/project-lead-2', { confirmAgentId: 'project-lead-2' })).status, 200)
  await page.evaluate(() => window.dispatchEvent(new Event('foxwarm:agents-changed')))
  await start('project-lead')
  await page.type('[data-agent-template-name]', '菜谱')
  await page.type('[data-agent-template-answer]', 'Collect recipes.\nPrint them.')
  await create()
  await until(() => agent('project-lead-3'), 'the next free ID')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
  await until(async () => (await composer()).includes('“菜谱”'), 'the main Session to open')
  assert.match(await memoryOf('project-lead-3'), /Name: 菜谱( 2)?\n\nCollect recipes\.\nPrint them\.\n\n## Project directory\n/)
})

test('what has to be corrected opens the part it is folded in', async () => {
  await start('project-lead')
  await page.type('[data-agent-template-name]', 'Recipes')
  await more()
  await page.$eval('[data-agent-id]', input => input.select())
  await page.keyboard.type('project-lead-2')
  await press('[data-agent-template-more] > summary')
  assert.equal(await isOpen('[data-agent-template-more]'), false)
  await create()
  assert.equal(await alert(), texts.text('agentCreation.error.agentIdTaken'))
  assert.equal(await isOpen('[data-agent-template-more]'), true)
  await page.waitForFunction(() => document.activeElement?.matches('[data-agent-id][aria-invalid="true"]'))
  // Emptied, the ID follows the name again.
  await page.$eval('[data-agent-id]', input => input.select())
  await page.keyboard.press('Backspace')
  assert.equal(await page.$eval('[data-agent-id]', input => input.placeholder), 'recipes-2')
  await press('[data-agent-template-permissions-toggle]')
  await chooseSelectOption(page, '[data-agent-permission-preset]', 'agent')
  await press('[data-agent-template-permissions-toggle]')
  await create()
  assert.equal(await alert(), texts.text('agentCreation.error.permissionSource'))
  await visible('[data-agent-permission-source]')
  await page.type('[data-agent-default-cwd]', 'recipes')
  await create()
  assert.equal(await alert(), texts.text('agentCreation.error.fullPath'))
  await discard()
})

test('the project folder can be picked', async () => {
  await mkdir(join(host.data, 'projects/website/src'), { recursive: true })
  await writeFile(join(host.data, 'projects/notes.txt'), '')
  await start('project-lead')
  await page.type('[data-agent-default-cwd]', join(host.data, 'projects'))
  await press('[data-agent-choose-folder]')
  await visible('[data-node-folder="website"]')
  assert.deepEqual(await page.$$eval('[data-node-folder]', rows => rows.map(row => row.dataset.nodeFolder)), ['website'])
  await press('[data-node-folder="website"]')
  await visible('[data-node-folder="src"]')
  await press('[data-node-folder="src"]')
  await page.waitForFunction(path => document.querySelector('[data-node-folder-path]').textContent === path, {}, join(host.data, 'projects/website/src'))
  await press('[data-node-folder-up]')
  await visible('[data-node-folder="src"]')
  await press('[data-node-folder-use]')
  await page.waitForSelector('[data-node-folder-dialog]', { hidden: true })
  assert.equal(await value('[data-agent-default-cwd]'), join(host.data, 'projects/website'))
  // A path that isn't there starts at the home directory, and Escape closes only the picker.
  await page.$eval('[data-agent-default-cwd]', input => input.select())
  await page.keyboard.type('/no/such/folder')
  await press('[data-agent-choose-folder]')
  await page.waitForFunction(() => document.querySelector('[data-node-folder-path]')?.textContent.startsWith('/'))
  assert.equal(await page.$('[data-node-folder-dialog] [role="alert"]'), null)
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-node-folder-dialog]', { hidden: true })
  assert.equal(await value('[data-agent-default-cwd]'), '/no/such/folder')
  // One under the home directory is where the picker starts.
  await mkdir(join(home, 'sketches/logo'), { recursive: true })
  await page.$eval('[data-agent-default-cwd]', input => input.select())
  await page.keyboard.type('~/sketches')
  await press('[data-agent-choose-folder]')
  await visible('[data-node-folder="logo"]')
  assert.equal(await text('[data-node-folder-path]'), join(home, 'sketches'))
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-node-folder-dialog]', { hidden: true })
  await discard()
})

test('a typed folder is written out in full and looked at before the Agent is created', async () => {
  const problem = () => page.waitForSelector('[data-agent-folder-problem]').then(element => element.evaluate(node => [node.dataset.agentFolderProblem, node.querySelector('p').textContent]))
  const type = async path => { await page.$eval('[data-agent-default-cwd]', input => input.select()); await page.keyboard.type(path) }
  await mkdir(join(home, 'blog'))
  await writeFile(join(home, 'notes.txt'), '')
  await start('project-lead')
  await page.type('[data-agent-template-name]', 'Notes')
  await type('~/notes.txt')
  await create()
  assert.equal((await problem())[0], 'directoryNotFolder')
  await page.waitForFunction(() => document.activeElement?.matches('[data-agent-default-cwd][aria-invalid="true"]'))
  // The missing folder and the one above it are made only when asked for.
  await type('~/drafts/2027')
  assert.equal(await page.$('[data-agent-folder-problem]'), null)
  await create()
  const missing = join(home, 'drafts/2027')
  assert.deepEqual(await problem(), ['directoryMissing', texts.text('agentCreation.folder.missing', { path: missing })])
  assert.equal(await value('[data-agent-default-cwd]'), missing)
  assert.equal(await agent('notes'), undefined)
  await assert.rejects(stat(join(home, 'drafts')))
  await press('[data-agent-make-folder]')
  await until(() => agent('notes'), 'the Agent')
  assert.equal((await agent('notes')).defaultCwd, missing)
  assert.ok((await stat(missing)).isDirectory())
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
  await until(async () => (await composer()).startsWith('Look through the project folder of “Notes”'), 'the first message for a folder')
  await start('project-lead')
  await page.type('[data-agent-template-name]', 'Blog')
  await type('~/blog/')
  await create()
  await until(() => agent('blog'), 'the Agent')
  assert.equal((await agent('blog')).defaultCwd, join(home, 'blog'))
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
})

test('a folder that was asked for is there before the Agent is created', async () => {
  const other = await page.browser().newPage(), main = page
  await other.setViewport({ width: 1440, height: 900 })
  await other.setRequestInterception(true)
  let failing = {}
  other.on('request', request => {
    const operation = new URL(request.url()).pathname.split('/').at(-1), answer = failing[operation]
    return answer ? request.respond({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) }) : request.continue()
  })
  const problem = kind => visible(`[data-agent-folder-problem="${kind}"]`)
  const unavailable = { status: 503, body: { error: 'The Node is away.', code: 'Unavailable' } }, denied = { status: 403, body: { error: 'Permission denied', code: 'NoPermissions' } }
  await other.goto(host.origin)
  await waitForWebUiReady(other)
  page = other
  try {
    await start('project-lead')
    await page.type('[data-agent-template-name]', 'Atelier')
    await page.type('[data-agent-default-cwd]', join(home, 'atelier/plans'))
    await create()
    await problem('directoryMissing')
    // The Node goes away between the look and the request, then only looks fail, then it refuses.
    failing = { stat: unavailable, 'create-directory': unavailable }
    await press('[data-agent-make-folder]')
    await problem('directoryNotMade')
    // Create and Enter wait for it as well.
    for (const submit of [create, async () => { await page.focus('[data-agent-template-name]'); await page.keyboard.press('Enter') }]) {
      const looked = other.waitForResponse(response => response.url().includes('/create-directory'))
      await submit()
      await looked
      await problem('directoryNotMade')
      await page.waitForFunction(() => !document.querySelector('form[role="dialog"] button[type="submit"]').disabled)
      assert.equal(await agent('atelier'), undefined)
    }
    failing = { 'create-directory': denied }
    await press('[data-agent-make-folder]')
    await problem('directoryNoAccess')
    assert.equal(await agent('atelier'), undefined)
    // Refused access is said at the first look too.
    failing = { stat: denied }
    await create()
    await problem('directoryNoAccess')
    assert.equal(await agent('atelier'), undefined)
    // Another path is a new question.
    failing = {}
    await page.$eval('[data-agent-default-cwd]', input => input.select())
    await page.keyboard.type(join(home, 'atelier/notes'))
    await create()
    await problem('directoryMissing')
    await assert.rejects(stat(join(home, 'atelier')))
    await page.$eval('[data-agent-default-cwd]', input => input.select())
    await page.keyboard.type(join(home, 'atelier/plans'))
    // Someone else makes it meanwhile.
    await mkdir(join(home, 'atelier/plans'), { recursive: true })
    await create()
    await until(() => agent('atelier'), 'the Agent')
    assert.equal((await agent('atelier')).defaultCwd, join(home, 'atelier/plans'))
    await page.waitForSelector('form[role="dialog"]', { hidden: true })
  } finally { page = main; await other.close(); await main.bringToFront() }
})

test('an answer that got lost doesn\'t create a second Agent', async () => {
  // `reaches`: whether Main gets the request whose answer is lost. `status`: what something in between answers instead.
  const lose = (reaches, status = 0) => page.evaluate((reaches, status) => {
    const real = window.fetch
    window.fetch = async (input, init) => {
      if (init?.method !== 'POST' || !new URL(String(input?.url ?? input), location.href).pathname.endsWith('/api/agents')) return real(input, init)
      window.fetch = real
      if (reaches) await real(input, init)
      if (status) return new Response('{"error":"Bad gateway"}', { status, headers: { 'Content-Type': 'application/json' } })
      throw new TypeError('Failed to fetch')
    }
  }, reaches, status)
  const atlases = async () => (await host.api('GET', '/api/agents')).body.agents.filter(row => row.id.startsWith('atlas')).map(row => [row.id, row.displayName])
  await start('project-lead')
  await page.type('[data-agent-template-name]', 'Atlas')
  await page.type('[data-agent-default-cwd]', join(home, 'atlas'))
  await create()
  await visible('[data-agent-folder-problem="directoryMissing"]')
  await lose(false)
  await press('[data-agent-make-folder]')
  // The folder is there now, so only the missing answer is left to say.
  await page.waitForFunction(text => document.querySelector('form[role="dialog"] [role="alert"]')?.textContent === text, {}, texts.text('agentCreation.error.unknownResult'))
  assert.deepEqual(await atlases(), [])
  await lose(true)
  await create()
  await visible('[data-agent-maybe-created="atlas"]')
  assert.equal(await page.$eval('form[role="dialog"] button[type="submit"]', button => button.disabled), true)
  assert.equal(await page.$eval('[data-agent-id]', input => input.value), 'atlas')
  assert.deepEqual(await atlases(), [['atlas', 'Atlas']])
  // Another one is a decision of its own.
  await more()
  await page.$eval('[data-agent-id]', input => input.select())
  await page.keyboard.type('atlas-b')
  assert.equal(await page.$('[data-agent-maybe-created]'), null)
  await page.$eval('[data-agent-id]', input => input.select())
  await page.keyboard.type('atlas')
  await press('[data-agent-maybe-created] [data-agent-view-created]')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
  await visible('[data-architecture-agent-id="atlas"]')
  assert.equal((await atlases()).length, 1)
  // An ID that was listed before belongs to someone else, also when nothing answers.
  await start('project-lead')
  await page.type('[data-agent-template-name]', 'Relay')
  await more()
  await page.$eval('[data-agent-id]', input => input.select())
  await page.keyboard.type('atlas')
  await lose(false)
  await create()
  assert.equal(await alert(), texts.text('agentCreation.error.agentIdTaken'))
  assert.equal(await page.$('[data-agent-maybe-created]'), null)
  await page.$eval('[data-agent-id]', input => input.select())
  await page.keyboard.press('Backspace')
  await page.reload({ waitUntil: 'networkidle0' })
  await waitForWebUiReady(page)
  // An error from a proxy says as little as no answer.
  await start('project-lead')
  await page.type('[data-agent-template-name]', 'Relay')
  await lose(true, 502)
  await create()
  await visible('[data-agent-maybe-created="relay"]')
  assert.equal(await agent('relay-2'), undefined)
  await press('[data-agent-maybe-created] [data-agent-view-created]')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
})

test('the embedded Sidebar keeps the ID too when nothing can be read for a while', async () => {
  const side = await page.browser().newPage(), main = page
  await side.setViewport({ width: 1100, height: 900 })
  await side.goto(host.origin + '/?foxwarmEmbed=sidebar&foxwarmEmbedNonce=template-embed-side-0001', { waitUntil: 'networkidle0' })
  page = side
  try {
    await press('button[aria-haspopup="dialog"][aria-label="New session"]')
    await press('[data-creation-new-agent]')
    await press('[data-agent-template="project-lead"]')
    await press('[data-agent-template-use]')
    await visible('[data-agent-template-name]')
    await page.type('[data-agent-template-name]', 'Embedded')
    // Main creates the Agent; its answer and every list after it are lost.
    await page.evaluate(() => {
      const real = window.fetch
      let down = false
      window.reconnect = () => { window.fetch = real }
      window.fetch = async (input, init) => {
        if (!down && init?.method === 'POST' && new URL(String(input?.url ?? input), location.href).pathname.endsWith('/api/agents')) { down = true; await real(input, init) }
        if (down) throw new TypeError('Failed to fetch')
        return real(input, init)
      }
    })
    await create()
    assert.equal(await alert(), texts.text('agentCreation.error.unknownResult'))
    await page.evaluate(() => window.reconnect())
    await create()
    await visible('[data-agent-maybe-created="embedded"]')
    assert.deepEqual((await host.api('GET', '/api/agents')).body.agents.filter(row => row.id.startsWith('embedded')).map(row => row.id), ['embedded'])
  } finally { page = main; await side.close(); await main.bringToFront() }
})

test('where a check runs is settled by the Node list, not by a guess before it', async () => {
  let release, directory = new Promise(resolve => { release = resolve })
  await withDirectory(() => directory, async () => {
    await start('weekly-check')
    await more()
    await page.$eval('[data-agent-id]', input => input.select())
    await page.keyboard.type('host-check')
    await visible('[data-agent-node-list="loading"]')
    assert.equal(await page.$('[data-agent-template-on-master]'), null)
    await create()
    assert.equal(await agent('host-check'), undefined)
    assert.ok(await page.$('form[role="dialog"]'))
    // The list couldn't be read; the next attempt names another Node as the default.
    release(null)
    await visible('[data-agent-node-list="failed"]')
    directory = Promise.resolve({ nodes: [cliNode('studio')], masterNode: true, agentDefaultNode: 'studio' })
    await press('[data-agent-node-list] button')
    await page.waitForSelector('[data-agent-node-list]', { hidden: true })
    assert.equal(await page.$('[data-agent-template-on-master]'), null)
    assert.equal(await text('[data-agent-template-ability]'), texts.text('agentCreation.ability.ownMachine', { place: texts.text('agentCreation.place.node', { node: 'studio' }) }))
    // Master is still a choice, and goes with the permissions for it.
    await chooseSelectOption(page, '[data-agent-default-node]', 'master')
    await press('[data-agent-template-on-master]')
    await create()
    await until(() => agent('host-check'), 'a check of master')
    assert.equal((await agent('host-check')).defaultNode, 'master')
    await page.waitForSelector('form[role="dialog"]', { hidden: true })
  })
})

test('only the current Node list says where an Agent starts', async () => {
  let directory = { nodes: [cliNode('studio')], masterNode: false }
  await withDirectory(() => directory, async () => {
    const blocked = async () => { await create(); assert.equal(await alert(), texts.text('agentCreation.error.needsNode')) }
    const leave = async () => { await page.keyboard.press('Escape'); await page.waitForSelector('form[role="dialog"]', { hidden: true }) }
    await start('weekly-check')
    assert.match(await text('[data-agent-default-node]'), /studio/)
    await leave()
    // The Node was removed since; the form opens before the new answer.
    let release
    directory = new Promise(resolve => { release = resolve })
    await start('weekly-check')
    await visible('[data-agent-node-list="loading"]')
    assert.equal(await page.$('[data-agent-default-node]'), null)
    release({ nodes: [], masterNode: false })
    await visible('[data-agent-needs-node]')
    await blocked()
    await leave()
    // A default that names a Node which is gone is no Node, without and with master.
    directory = { nodes: [], masterNode: false, agentDefaultNode: 'studio' }
    await start('weekly-check')
    await visible('[data-agent-needs-node] [data-agent-template-add-node]')
    assert.equal(await text('[data-agent-template-ability]'), texts.text('agentCreation.ability.noNode'))
    await blocked()
    await leave()
    // Neither is it offered while the next list is read.
    directory = new Promise(resolve => { release = resolve })
    await start('weekly-check')
    await visible('[data-agent-node-list="loading"]')
    assert.equal(await page.$('[data-agent-default-node]'), null)
    release({ nodes: [], masterNode: true, agentDefaultNode: 'studio' })
    await visible('[data-agent-needs-node]')
    assert.equal(await text('[data-agent-needs-node] p'), texts.text('agentCreation.machine.chooseNode'))
    await blocked()
    await chooseSelectOption(page, '[data-agent-default-node]', 'master')
    await visible('[data-agent-template-on-master]')
    await discard()
    // One that is only offline will be back.
    directory = { nodes: [cliNode('studio', false)], masterNode: false, agentDefaultNode: 'studio' }
    await start('weekly-check')
    assert.equal(await page.$('[data-agent-needs-node]'), null)
    assert.equal(await text('[data-agent-template-ability]'), texts.text('agentCreation.ability.ownMachine', { place: texts.text('agentCreation.place.node', { node: 'studio' }) }))
    await leave()
  })
})

test('a copy of permissions waits for the Node list, since it may refuse any Node', async () => {
  assert.equal((await host.api('POST', '/api/agents', { agentId: 'indoors', rules: [{ node: { exact: 'studio' }, action: 'deny' }] })).status, 201)
  let release
  const directory = new Promise(resolve => { release = resolve })
  await withDirectory(() => directory, async () => {
    await start('project-lead')
    await page.type('[data-agent-template-name]', 'Indoor plan')
    await press('[data-agent-template-permissions-toggle]')
    await chooseSelectOption(page, '[data-agent-permission-preset]', 'agent')
    await chooseSelectOption(page, '[data-agent-permission-source]', 'indoors')
    await visible('[data-agent-node-list="loading"]')
    await create()
    assert.ok(await page.$('form[role="dialog"]'))
    release({ nodes: [cliNode('studio')], masterNode: true, agentDefaultNode: 'studio' })
    await visible('[data-permission-node-warning]')
    await create()
    assert.equal(await alert(), texts.text('agentCreation.error.otherNode', { node: 'studio' }))
    assert.equal(await agent('indoor-plan'), undefined)
    await discard()
  })
})

test('a node that does not answer holds up only a folder under its home directory', () => withNodes([cliNode('studio')], async () => {
  await start('weekly-check')
  await more()
  await page.$eval('[data-agent-id]', input => input.select())
  await page.keyboard.type('log-check')
  await page.type('[data-agent-default-cwd]', '~/logs')
  await create()
  assert.equal(await page.waitForSelector('[data-agent-folder-problem]').then(element => element.evaluate(node => node.dataset.agentFolderProblem)), 'directoryNoHome')
  await page.$eval('[data-agent-default-cwd]', input => input.select())
  await page.keyboard.type('/srv/logs')
  await create()
  await until(() => agent('log-check'), 'the Agent')
  const created = await agent('log-check')
  assert.deepEqual([created.defaultNode, created.defaultCwd, created.rules], ['studio', '/srv/logs', rules])
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
}))

test('the machine is asked about only when there is a choice', async () => {
  await withNodes([cliNode('studio'), cliNode('attic', false)], async () => {
    await start('project-lead')
    await visible('[data-agent-default-node]')
    assert.equal(await text('[data-agent-template-ability]'), texts.text('agentCreation.ability.everywhere', { place: texts.text('agentCreation.place.master') }))
    await chooseSelectOption(page, '[data-agent-default-node]', 'studio')
    assert.match(await text('[data-agent-template-ability]'), /studio/)
    await discard()
    // The first other machine is filled in where the template needs one.
    await start('weekly-check')
    assert.match(await text('[data-agent-default-node]'), /studio/)
    assert.equal(await page.$('[data-permission-node-warning]'), null)
    // Master is checked only when that is chosen too; another node takes the choice back.
    const on = () => page.$eval('[data-agent-template-on-master]', input => input.checked)
    await chooseSelectOption(page, '[data-agent-default-node]', '')
    assert.equal(await on(), false)
    await create()
    assert.match(await alert(), /Check this machine/)
    await press('[data-agent-template-on-master]')
    assert.match(await text('[data-agent-template-ability]'), /run commands/)
    await chooseSelectOption(page, '[data-agent-default-node]', 'studio')
    assert.equal(await page.$('[data-agent-template-on-master]'), null)
    assert.equal(await text('[data-agent-template-ability]'), texts.text('agentCreation.ability.ownMachine', { place: texts.text('agentCreation.place.node', { node: 'studio' }) }))
    // That is what the form opened with, so there is nothing to discard.
    await page.keyboard.press('Escape')
    await page.waitForSelector('form[role="dialog"]', { hidden: true })
    // Other people talk to a channel assistant, so it has no such choice.
    await start('channel-assistant')
    await chooseSelectOption(page, '[data-agent-default-node]', '')
    assert.equal(await page.$('[data-agent-template-on-master]'), null)
    assert.equal(await text('[data-permission-node-warning] p'), texts.text('agentCreation.machine.refused', { place: texts.text('agentCreation.place.master') }))
    await discard()
  })
  // An offline one counts as well: no extra limits covers it once it is back.
  await withNodes([cliNode('attic', false)], async () => {
    await start('project-lead')
    await visible('[data-agent-default-node]')
    assert.equal(await text('[data-agent-template-ability]'), texts.text('agentCreation.ability.everywhere', { place: texts.text('agentCreation.place.master') }))
    await page.keyboard.press('Escape')
    await page.waitForSelector('form[role="dialog"]', { hidden: true })
    await start('weekly-check')
    await press('[data-agent-template-on-master]')
    assert.equal(await text('[data-agent-template-ability]'), texts.text('agentCreation.ability.everywhere', { place: texts.text('agentCreation.place.master') }))
    await discard()
  })
})

test('a missing node is named and Add node opens Nodes', async () => {
  await choose('weekly-check')
  assert.equal(await page.$('[data-agent-template-need="node"]'), null)
  await press('[data-agent-template="channel-assistant"]')
  await visible('[data-agent-template-need="node"][data-ready="false"]')
  await press('[data-agent-template-need="node"] button')
  await visible('[data-node-onboarding-open]')
  assert.equal(await page.$('[data-agent-template-chooser]'), null)
})

test('a template fills in the form and Create makes the Agent, its timer and an unsent first message', async () => {
  await choose('weekly-check')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  assert.equal(await value('[data-agent-id]'), 'weekly-check')
  assert.equal(await page.$eval('[data-agent-template-timer]', input => input.checked), false)
  // The permissions refuse the only machine, so it is a choice nobody makes for the user, next to a way to add one.
  await visible('[data-agent-template-add-node]')
  assert.equal(await page.$eval('[data-agent-template-on-master]', input => input.checked), false)
  await create()
  assert.equal(await alert(), texts.text('agentCreation.error.nodeOrMaster', { choice: 'Check this machine' }))
  await page.waitForFunction(() => document.activeElement?.matches('[data-agent-template-on-master]'))
  await page.keyboard.press('Space')
  assert.equal(await text('[data-agent-template-ability]'), texts.text('agentCreation.ability.all', { place: texts.text('agentCreation.place.master') }))
  await more()
  await page.type('[data-agent-default-cwd]', home)
  await page.type('[data-agent-template-answer]', 'nginx must be running')
  assert.match(await page.$eval('[data-agent-template-memory]', input => input.value), /nginx must be running/)
  await press('[data-agent-template-timer]')
  // What the timer sends is shown before anything is created.
  assert.match(await text('[data-agent-template-timer-message]'), /compare with the previous result/)
  await create()
  await page.waitForFunction(() => [...document.querySelectorAll('.foxwarm-chat-composer-form .cm-content')].some(editor => editor.getClientRects().length && editor.textContent.startsWith('Check this machine')))
  const agent = (await host.api('GET', '/api/agents')).body.agents.find(row => row.id === 'weekly-check')
  assert.deepEqual(agent.rules ?? [], [])
  assert.equal(agent.defaultCwd, home)
  // What was agreed to is this machine, whatever the installation's default becomes.
  assert.equal(agent.defaultNode, 'master')
  assert.match(await readFile(join(host.data, 'agents/weekly-check/memory/MEMORY.md'), 'utf8'), /^# Weekly check\n[\s\S]*\n### Also check for the user\n\nnginx must be running\n\n## How to report/)
  const [timer] = await timers()
  assert.deepEqual([timer.sessionId, timer.cron, timer.paused], ['weekly-check/main', '0 9 * * 1', false])
  assert.equal(((await host.api('GET', '/api/sessions/weekly-check%2Fmain/history')).body.messages).filter(row => row.role === 'user').length, 0, 'nothing is sent')
})

test('an unchecked schedule creates no timer, and a taken ID gets the next number', async () => {
  await choose('weekly-check')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  assert.equal(await page.$eval('[data-agent-id]', input => input.value), 'weekly-check-2')
  // Back returns to the same template; nothing was filled in, so it doesn't ask.
  await press('[data-agent-template-back]')
  await visible('[data-agent-template-detail="weekly-check"]')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  await press('[data-agent-template-on-master]')
  await press('form[role="dialog"] button[type="submit"]')
  await until(async () => (await host.api('GET', '/api/agents')).body.agents.some(row => row.id === 'weekly-check-2'), 'weekly-check-2')
  await until(async () => (await composer()).startsWith('Check this machine'), 'the first message')
  assert.equal((await timers()).length, 1)
})

test('focus stays in the field being typed in when the form has just opened', async () => {
  // The form focuses its first field on a timer, which a busy page runs late.
  await page.evaluate(() => { const real = window.setTimeout; window.restoreTimeout = () => { window.setTimeout = real }; window.setTimeout = (run, delay, ...rest) => real(run, delay || 300, ...rest) })
  await choose('project-lead')
  await page.evaluate(() => {
    const seen = new MutationObserver(() => { const field = document.querySelector('[data-agent-default-cwd]'); if (field) { seen.disconnect(); field.focus() } })
    seen.observe(document.body, { childList: true, subtree: true })
  })
  await press('[data-agent-template-use]')
  await visible('[data-agent-default-cwd]')
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(await page.evaluate(() => document.activeElement.hasAttribute('data-agent-default-cwd')), true)
  await page.evaluate(() => window.restoreTimeout())
  await page.keyboard.press('Escape')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
})

test('templates that cannot be loaded say so and can be retried', async () => {
  await page.evaluate(() => { const real = window.fetch; window.fetch = (url, init) => { if (!String(url).includes('/agent-templates')) return real(url, init); window.fetch = real; return Promise.resolve(new Response('{"error":"Templates are unavailable."}', { status: 500 })) } })
  await page.click('[data-sidebar-nav="management"]')
  await chooseManagementSection(page, 'agents')
  await press('[data-management-actions] button[aria-haspopup="dialog"]')
  await visible('[data-setup-load-error]')
  await visible('[data-agent-template-blank]')
  await press('[data-setup-load-retry]')
  await visible('[data-agent-template="project-lead"]')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-agent-template-chooser]', { hidden: true })
})

test('an optional question left empty leaves no unfinished line', async () => {
  await choose('weekly-check')
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  const memory = () => value('[data-agent-template-memory]')
  assert.doesNotMatch(await memory(), /Also check|\{\{|\n{3}/)
  await page.type('[data-agent-template-answer]', 'certificates')
  assert.match(await memory(), /\n### Also check for the user\n\ncertificates\n\n## /)
  await page.keyboard.press('Escape')
  await press('[data-confirm-dialog-confirm]')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
})

test('an Agent whose permissions refuse the only machine isn\'t created until they are changed', async () => {
  await start('channel-assistant')
  await page.type('[data-agent-template-answer]', 'Answers questions')
  await page.type('[data-agent-default-cwd]', home)
  await create()
  assert.equal(await alert(), texts.text('agentCreation.error.node'))
  await visible('[data-permission-node-warning] [data-agent-template-add-node]')
  assert.equal(await agent('channel-assistant'), undefined)
  await press('[data-agent-template-permissions-toggle]')
  await chooseSelectOption(page, '[data-agent-permission-preset]', 'readOnly')
  assert.equal(await page.$('[data-permission-node-warning]'), null)
  await create()
  await until(() => agent('channel-assistant'), 'the Agent')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
})

test('a copy of permissions that refuse the machine is held up however it is worded', async () => {
  const [first, ...rest] = rules
  assert.equal((await host.api('POST', '/api/agents', { agentId: 'fenced', rules: [{ ...first, reason: 'Never here.' }, ...rest] })).status, 201)
  await page.evaluate(() => window.dispatchEvent(new Event('foxwarm:agents-changed')))
  await start('project-lead')
  await page.type('[data-agent-template-name]', 'Fence')
  await press('[data-agent-template-permissions-toggle]')
  await chooseSelectOption(page, '[data-agent-permission-preset]', 'agent')
  await chooseSelectOption(page, '[data-agent-permission-source]', 'fenced')
  await visible('[data-permission-node-warning]')
  await create()
  assert.equal(await alert(), texts.text('agentCreation.error.node'))
  assert.equal(await agent('fence'), undefined)
  await discard()
})

test('an edited prompt takes the place of the answer until it is restored', () => withNodes([cliNode('studio')], async () => {
  await start('channel-assistant')
  // A required answer is asked for before anything is created.
  await page.type('[data-agent-default-cwd]', '/srv/tidepool')
  await create()
  assert.match(await alert(), /What it helps with/)
  await page.waitForFunction(() => document.activeElement?.matches('[data-agent-template-answer][aria-invalid="true"]'))
  await page.$eval('[data-agent-default-cwd]', input => input.select())
  await page.keyboard.press('Backspace')
  await more()
  await page.type('[data-agent-template-memory]', '- Extra')
  assert.equal(await page.$eval('[data-agent-template-answer]', input => input.disabled), true)
  // Nor is an answer asked for: only the folder is still missing.
  await create()
  assert.match(await alert(), /reference files/)
  await press('[data-agent-template-memory-reset]')
  assert.equal(await page.$eval('[data-agent-template-answer]', input => input.disabled), false)
  assert.doesNotMatch(await value('[data-agent-template-memory]'), /- Extra/)
  // Nothing is filled in any more, so nothing is asked.
  await page.keyboard.press('Escape')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
}))

test('web search follows the default model, not its provider', async () => {
  const search = () => page.$eval('[data-agent-template-need="webSearchModel"]', need => need.dataset.ready)
  const configure = model => host.save(`default: local/model-a\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic-key\n    webSearch: true\n    models: [${model}]\n`)
  for (const [model, ready] of [['model-a', 'true'], ['{ id: model-a, webSearch: false }', 'false']]) {
    await configure(model)
    await choose('topic-watch')
    await visible('[data-agent-template-need="webSearchModel"][data-ready]')
    assert.equal(await search(), ready, model)
    // Without it, a schedule would only report that it can't search.
    await press('[data-agent-template-use]')
    assert.equal(await page.$eval('[data-agent-template-timer]', input => input.disabled), ready === 'false')
    assert.equal(!!await page.$('[data-agent-template-timer-needs] button'), ready === 'false')
    await press('[data-agent-template-back]')
    await visible('[data-agent-template-detail]')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-agent-template-chooser]', { hidden: true })
  }
})

test('without master and without any node, only what needs no node can be created', () => withDirectory(() => ({ nodes: [], masterNode: false }), async () => {
  const ability = () => text('[data-agent-template-ability]')
  for (const template of ['weekly-check', 'channel-assistant']) {
    await choose(template)
    await visible('[data-agent-template-need="node"][data-ready="false"] button')
    await press('[data-agent-template-use]')
    await visible('[data-agent-needs-node] [data-agent-template-add-node]')
    assert.equal(await page.$('[data-agent-template-on-master]'), null)
    assert.equal(await ability(), texts.text('agentCreation.ability.noNode'))
    if (template === 'channel-assistant') { await page.type('[data-agent-template-answer]', 'Answers'); await page.type('[data-agent-default-cwd]', '/srv/docs') }
    const before = (await host.api('GET', '/api/agents')).body.agents.length
    await create()
    assert.equal(await alert(), texts.text('agentCreation.error.needsNode'))
    assert.equal((await host.api('GET', '/api/agents')).body.agents.length, before)
    await page.keyboard.press('Escape')
    if (template === 'channel-assistant') await press('[data-confirm-dialog-confirm]')
    await page.waitForSelector('form[role="dialog"]', { hidden: true })
  }
  await start('project-lead')
  assert.equal(await ability(), texts.text('agentCreation.ability.noNodeAll'))
  await page.type('[data-agent-template-name]', 'Cloud')
  await create()
  await until(() => agent('cloud'), 'the Agent')
  await page.waitForSelector('form[role="dialog"]', { hidden: true })
}))

test('a shared template is offered after the built-in ones, and a broken one says why', async () => {
  await choose('shared:topic-watch')
  assert.equal(await page.$$eval('[data-agent-template]', rows => rows.at(-1).dataset.agentTemplate), 'shared:topic-watch')
  assert.match(await page.$eval('[data-agent-template="shared:topic-watch"]', row => row.textContent), /Release watch/)
  assert.ok(await page.$('[data-agent-template="shared:topic-watch"] .lucide-git-pull-request'))
  assert.match(await page.$eval('[data-agent-template-invalid="broken"]', row => row.textContent), /permissions in template\.json must be one of/)
  assert.match(await page.$eval('[data-agent-template-invalid="schedule"]', row => row.textContent), /timer\.cron in template\.json isn’t a valid schedule: weekdays/)
  await press('[data-agent-template-use]')
  await visible('[data-agent-template-answer]')
  assert.equal(await page.$eval('[data-agent-id]', input => input.value), 'topic-watch')
})
