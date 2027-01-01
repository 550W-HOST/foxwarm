// Original App with an owned normal Main: Management › Agents › Skills lists an Agent's skills in
// lookup order (its own, inherited, shared, built in) with overrides and rule access, shows a
// built-in skill read-only, creates skills in the Agent and in Shared and opens editable skills
// in Code. Needs the prepared Code assets installed beside the Debug build.
// FOXWARM_SCREENSHOT_DIR=<dir> writes desktop and narrow screenshots in both themes.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { chooseManagementSection, codeChromeArgs, createHostFixture, until } from './mainHostFixture.mjs'
import { catalog } from './i18nCatalog.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

const assets = await access(resolve('dotnet/Foxwarm/bin/Debug/net10.0/packages/vscode-web/assets/vscode-web/out/vs/workbench/workbench.web.main.internal.js')).then(() => true, () => false)
const skip = assets ? false : 'Needs the prepared Code assets installed beside the Main build.'
const screenshots = screenshotDir(import.meta.url)
const theme = mode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode: mode })
const host = await createHostFixture('agent-skills', {
  chromeArgs: codeChromeArgs,
  onPage: page => page.evaluateOnNewDocument(light => {
    if (!localStorage.getItem('foxwarm_theme_selection_v3')) localStorage.setItem('foxwarm_theme_selection_v3', light)
  }, theme('light')),
})
const agents = join(host.data, 'agents')
const en = await catalog('systemAgents')
let page
const errors = []

async function skill(root, name, { description = `About ${name}.`, runnable = false } = {}) {
  const directory = join(root, name)
  await mkdir(directory, { recursive: true })
  const run = runnable ? 'run:\n  entry: scripts/run.py\n  effect: Does the thing.\n' : ''
  await writeFile(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n${run}---\n\n# ${name}\n`)
  if (runnable) { await mkdir(join(directory, 'scripts'), { recursive: true }); await writeFile(join(directory, 'scripts/run.py'), 'return 1\n') }
}

const group = name => `[data-skill-group="${name}"]`
const row = (groupName, name) => `${group(groupName)} [data-skill-name="${name}"]`
const rowNames = groupName => page.$$eval(`${group(groupName)} [data-skill-name]`, rows => rows.map(row => row.dataset.skillName))
const text = selector => page.$eval(selector, element => element.textContent.trim())

async function showSkills(agentId, phone = false) {
  if (phone) {
    await page.click('#mobile-tab-manage')
    await page.waitForSelector('[data-management-index] [data-management-nav="agents"]', { visible: true })
    await page.click('[data-management-index] [data-management-nav="agents"]')
  } else {
    await page.click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'agents')
  }
  await page.waitForSelector(`[data-architecture-agent-id="${agentId}"]`, { visible: true })
  await page.click(`[data-architecture-agent-id="${agentId}"]`)
  await page.waitForSelector(`[data-architecture-agent-inspector-id="${agentId}"] [data-agent-tab="skills"]`, { visible: true })
  await page.click(`[data-architecture-agent-inspector-id="${agentId}"] [data-agent-tab="skills"]`)
  await page.waitForSelector('[data-skill-layers]', { visible: true })
}

/** Runs `action`, then waits for Code on master to read `file` and show its text in the active editor. */
async function opensInCode(action, file) {
  const read = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname.endsWith('/vscode-web/fs/read-file') && url.searchParams.get('nodeId') === 'master' && url.searchParams.get('path') === file
  }, { timeout: 90_000 })
  await action()
  assert((await read).ok())
  const nameLine = (await readFile(file, 'utf8')).split('\n').find(line => line.startsWith('name:'))
  const frame = await until(() => page.frames().find(frame => {
    const url = new URL(frame.url() || 'about:blank')
    return url.pathname.endsWith('/vscode-web/') && url.searchParams.get('nodeId') === 'master'
  }), 'the master Code frame')
  await frame.waitForFunction(() => [...document.querySelectorAll('.editor-group-container .tab.active')].some(tab => tab.textContent.includes('SKILL.md')), { timeout: 60_000 })
  await frame.waitForFunction(line => [...document.querySelectorAll('.editor-instance .view-lines')].some(lines => lines.textContent.replace(/\u00a0/g, ' ').includes(line)), { timeout: 30_000 }, nameLine)
}

async function create(name, target, { trigger = '[data-skill-new]' } = {}) {
  await page.click(trigger)
  await page.waitForSelector('[data-new-skill-dialog]', { visible: true })
  if (target) await page.click(`[data-new-skill-target="${target}"]`)
  await page.click('[data-new-skill-name]', { clickCount: 3 })
  await page.type('[data-new-skill-name]', name)
}

async function shoot(name, selector = '[data-management-center]') {
  if (!screenshots) return
  await mkdir(screenshots, { recursive: true })
  const element = await page.$(selector)
  const { x, y, width, height } = await element.boundingBox()
  const viewport = page.viewport()
  await page.screenshot({ path: join(screenshots, name), captureBeyondViewport: false, clip: { x, y, width: Math.min(width, viewport.width - x), height: Math.min(height, viewport.height - y) } })
}

before(async () => {
  if (skip) return
  await writeFile(join(host.data, 'state/config.yaml'), JSON.stringify({ bot: { httpPort: host.port }, channels: { webui: {} } }))
  await writeFile(host.modelPath, JSON.stringify({ default: 'local', providers: { local: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:9', models: ['wire'], contextLimit: 100000 } } }))
  await host.start()
  for (const body of [{ agentId: 'base' }, { agentId: 'worker', inheritAgent: 'base' }]) {
    const created = await host.api('POST', '/api/agents', body)
    assert.equal(created.status, 201, JSON.stringify(created))
  }
  await skill(join(agents, 'base/skills'), 'notes', { description: 'Notes kept by every base agent.' })
  await skill(join(agents, 'base/skills'), 'style-guide', { description: 'House style for written answers.' })
  await skill(join(agents, 'worker/skills'), 'deploy', { description: 'Ship a build to staging.', runnable: true })
  await skill(join(agents, 'worker/skills'), 'notes', { description: 'Notes for this worker.' })
  await skill(join(agents, 'worker/skills'), 'private-notes', { description: 'Kept away from this agent.' })
  const rules = await host.api('PUT', '/api/agents/worker', { rules: [
    { id: 'hide', action: 'deny', tool: { source: 'builtin', name: 'skill' }, args: { skillName: 'private-notes' } },
    { id: 'no-run', action: 'deny', tool: { source: 'builtin', name: 'run_skill' }, args: { skillName: 'deploy' } },
  ] })
  assert.equal(rules.status, 200, JSON.stringify(rules))
  page = await host.openApp()
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewport({ width: 1440, height: 1000 })
})
after(async () => {
  try { if (page) await host.stop() } finally { await host.cleanup() }
})

test('an Agent without skills shows its own and the shared group empty, and a built-in skill opens read-only', { skip }, async () => {
  await showSkills('main')
  const groups = await page.$$eval('[data-skill-group]', items => items.map(item => item.dataset.skillGroup))
  assert.deepEqual(groups, ['own', 'shared', 'builtIn'])
  assert.equal(await text(`${group('own')} [data-skill-empty] span`), en.text('systemAgents.skills.emptyOwn'))
  assert.equal(await text(`${group('shared')} [data-skill-empty] span`), en.text('systemAgents.skills.emptyShared'))
  assert((await rowNames('builtIn')).includes('advisor'))
  assert.equal(await page.$(`${row('builtIn', 'advisor')} [data-skill-open]`), null)
  assert(await page.$(`${row('builtIn', 'advisor')} [data-skill-runnable]`), 'advisor is runnable')
  await shoot('skills-empty-desktop-light.png')

  const manifest = await readFile(resolve('dotnet/Foxwarm/bin/Debug/net10.0/skills/advisor/SKILL.md'), 'utf8')
  const description = /^description: (.+)$/m.exec(manifest)[1]
  const view = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/agents/main/skills/global'))
  await page.click(`${row('builtIn', 'advisor')} [data-skill-view]`)
  assert((await view).ok())
  await page.waitForSelector('[data-file-viewer]', { visible: true })
  await page.waitForFunction(text => document.querySelector('[data-file-viewer]')?.textContent.includes(text), {}, description.slice(0, 60))
  assert((await text('[data-file-viewer] [id]')).includes('advisor'))
  await shoot('skills-view-builtin-light.png', '[data-file-viewer]')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-file-viewer]', { hidden: true })
})

test('New skill in Shared creates the shared folder and opens the skill in Code', { skip }, async () => {
  await showSkills('main')
  await create('my skill', null, { trigger: `${group('shared')} [data-skill-group-new]` })
  assert.equal(await page.$eval('[data-new-skill-target="shared"]', button => button.getAttribute('aria-pressed')), 'true')
  await page.click('[data-new-skill-create]')
  assert.equal(await text('[data-new-skill-error]'), en.text('systemAgents.skills.new.invalid'))
  await page.click('[data-new-skill-name]', { clickCount: 3 }); await page.type('[data-new-skill-name]', 'memory')
  await page.click('[data-new-skill-create]')
  assert.equal(await text('[data-new-skill-error]'), en.text('systemAgents.skills.new.reserved', { name: 'memory' }))
  await page.click('[data-new-skill-name]', { clickCount: 3 }); await page.type('[data-new-skill-name]', 'handbook')
  await shoot('skills-new-dialog-light.png', '[data-new-skill-dialog]')
  const file = join(agents, '@skills/handbook/SKILL.md')
  await opensInCode(() => page.click('[data-new-skill-create]'), file)
  assert.equal(await readFile(file, 'utf8'), `---\nname: "handbook"\ndescription: ${en.text('systemAgents.skills.template.description')}\n---\n\n# handbook\n`)

  await showSkills('main')
  await page.waitForSelector(row('shared', 'handbook'))
  assert.equal(await page.$(`${group('shared')} [data-skill-empty]`), null)
})

test('New skill in this Agent creates its skills folder; an existing name is refused', { skip }, async () => {
  await showSkills('main')
  await create('checklist', 'own')
  const file = join(agents, 'main/skills/checklist/SKILL.md')
  await opensInCode(() => page.click('[data-new-skill-create]'), file)
  assert.match(await readFile(file, 'utf8'), /^---\nname: "checklist"\n/)

  await showSkills('main')
  await page.waitForSelector(row('own', 'checklist'))
  await create('checklist', 'own')
  await page.click('[data-new-skill-create]')
  assert.equal(await text('[data-new-skill-error]'), en.text('systemAgents.skills.new.exists', { name: 'checklist' }))
  await page.click('[data-new-skill-target="shared"]')
  await page.click('[data-new-skill-name]', { clickCount: 3 }); await page.type('[data-new-skill-name]', 'handbook')
  await page.click('[data-new-skill-create]')
  assert.equal(await text('[data-new-skill-error]'), en.text('systemAgents.skills.new.exists', { name: 'handbook' }))
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-new-skill-dialog]', { hidden: true })
})

test('an inheriting Agent lists skills by source, with overrides and rule access, and opens each source in Code', { skip }, async () => {
  await skill(join(agents, '@skills'), 'timer-automation', { description: 'Installation timer conventions.' })
  await showSkills('worker')
  const groups = await page.$$eval('[data-skill-group]', items => items.map(item => item.dataset.skillGroup))
  assert.deepEqual(groups, ['own', 'inherited:base', 'shared', 'builtIn'])
  assert.deepEqual(await rowNames('own'), ['deploy', 'notes', 'private-notes'])
  assert.deepEqual(await rowNames('inherited:base'), ['notes', 'style-guide'])
  assert.deepEqual(await rowNames('shared'), ['handbook', 'timer-automation'])
  assert((await rowNames('builtIn')).includes('timer-automation'))

  // Rule access: the run denial leaves a runnable skill load-only; the load denial hides one.
  assert(await page.$(`${row('own', 'deploy')} [data-skill-runnable]`))
  assert.equal(await page.$eval(row('own', 'deploy'), element => element.dataset.skillAccess), 'load')
  assert((await text(row('own', 'deploy'))).includes(en.text('systemAgents.skills.loadOnly')))
  assert.equal(await page.$eval(row('own', 'private-notes'), element => element.dataset.skillAccess), 'hidden')
  assert((await text(row('own', 'private-notes'))).includes(en.text('systemAgents.skills.hidden')))
  assert.equal(await page.$eval(row('own', 'notes'), element => element.dataset.skillAccess), 'load')

  // Overridden definitions are muted and name what wins.
  for (const [selector, key] of [
    [row('inherited:base', 'notes'), en.text('systemAgents.skills.overriddenOwn')],
    [row('builtIn', 'timer-automation'), en.text('systemAgents.skills.overriddenShared')],
  ]) {
    assert.equal(await page.$eval(selector, element => element.dataset.skillOverridden), 'true')
    assert.equal(await text(`${selector} [data-skill-overridden-by]`), key)
  }
  assert.equal(await page.$eval(row('shared', 'timer-automation'), element => element.dataset.skillOverridden), 'false')

  // Creation explains a same-named skill elsewhere.
  await create('timer-automation', 'own')
  await page.waitForSelector('[data-new-skill-conflict="overrides"]')
  await page.click('[data-new-skill-target="shared"]')
  await page.click('[data-new-skill-create]')
  assert.equal(await text('[data-new-skill-error]'), en.text('systemAgents.skills.new.exists', { name: 'timer-automation' }))
  await page.click('[data-new-skill-name]', { clickCount: 3 }); await page.type('[data-new-skill-name]', 'notes')
  await page.waitForSelector('[data-new-skill-conflict="overridden"]')
  // A skill can't sit inside another one in the same place.
  await page.click('[data-new-skill-target="own"]')
  await page.click('[data-new-skill-name]', { clickCount: 3 }); await page.type('[data-new-skill-name]', 'notes/today')
  await page.click('[data-new-skill-create]')
  assert.equal(await text('[data-new-skill-error]'), en.text('systemAgents.skills.new.nested', { name: 'notes' }))

  // A failed refresh keeps the list and the open dialog with its draft.
  const faults = await page.createCDPSession()
  let refused = 0
  faults.on('Fetch.requestPaused', ({ requestId }) => {
    refused++
    return faults.send('Fetch.fulfillRequest', { requestId, responseCode: 503, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from('{"error":"Service unavailable."}').toString('base64') })
  })
  await faults.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/agents/worker/skills' }] })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.waitForSelector('[data-skill-refresh-error]', { visible: true })
  assert.equal(refused, 1)
  assert.equal(await text('[data-skill-refresh-error] span'), 'Service unavailable.')
  assert.deepEqual(await rowNames('own'), ['deploy', 'notes', 'private-notes'])
  assert.equal(await page.$eval('[data-new-skill-name]', input => input.value), 'notes/today')
  await faults.send('Fetch.disable'); await faults.detach()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.waitForSelector('[data-skill-refresh-error]', { hidden: true })
  assert.equal(await page.$eval('[data-new-skill-name]', input => input.value), 'notes/today')
  await page.keyboard.press('Escape')

  if (screenshots) {
    for (const mode of ['light', 'dark']) {
      await page.evaluate(selection => localStorage.setItem('foxwarm_theme_selection_v3', selection), theme(mode))
      for (const [label, viewport] of [['desktop', { width: 1440, height: 1000 }], ['narrow', { width: 390, height: 844, isMobile: true, hasTouch: true }]]) {
        await page.setViewport(viewport)
        // A phone opens on its home page; a desktop reload keeps the Management tab.
        if (viewport.isMobile) await page.goto(host.origin + '/', { waitUntil: 'networkidle0' })
        else await page.reload({ waitUntil: 'networkidle0' })
        await waitForWebUiReady(page)
        await showSkills('worker', label === 'narrow')
        await page.waitForSelector(row('own', 'deploy'))
        await shoot(`skills-${label}-${mode}.png`, label === 'narrow' ? 'body' : '[data-management-center]')
      }
    }
    await page.evaluate(selection => localStorage.setItem('foxwarm_theme_selection_v3', selection), theme('light'))
    await page.evaluate(() => localStorage.setItem('foxwarm_locale_v1', 'zh-CN'))
    await page.setViewport({ width: 1440, height: 1000 })
    await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
    await showSkills('worker')
    await page.waitForSelector(row('own', 'deploy'))
    await shoot('skills-desktop-light-zh-CN.png')
    await page.click('[data-skill-new]'); await page.waitForSelector('[data-new-skill-dialog]', { visible: true })
    await page.type('[data-new-skill-name]', 'advisor')
    await page.waitForSelector('[data-new-skill-conflict="overrides"]')
    await shoot('skills-new-dialog-light-zh-CN.png', '[data-new-skill-dialog]')
    await page.keyboard.press('Escape')
    await page.evaluate(() => localStorage.removeItem('foxwarm_locale_v1'))
    await page.reload({ waitUntil: 'networkidle0' }); await waitForWebUiReady(page)
    await showSkills('worker')
  }

  // Each editable source opens its own folder's SKILL.md in Code.
  await opensInCode(() => page.click(`${row('inherited:base', 'style-guide')} [data-skill-open]`), join(agents, 'base/skills/style-guide/SKILL.md'))
  await showSkills('worker')
  await opensInCode(() => page.click(`${row('shared', 'timer-automation')} [data-skill-open]`), join(agents, '@skills/timer-automation/SKILL.md'))
  await showSkills('worker')
  await opensInCode(() => page.click(`${row('own', 'deploy')} [data-skill-open]`), join(agents, 'worker/skills/deploy/SKILL.md'))

  // The inherited Agent's name selects it.
  await showSkills('worker')
  await page.click(`${group('inherited:base')} button.font-mono`)
  await page.waitForSelector('[data-architecture-agent-inspector-id="base"] [data-skill-layers]')
  assert.deepEqual(await rowNames('own'), ['notes', 'style-guide'])
  assert.deepEqual(errors, [])
})
