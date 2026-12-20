import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHostFixture, sleep } from './mainHostFixture.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'
import { screenshotDir } from './screenshots.mjs'

// A Session's plan on a real Main: its status sits in the Session header (simple mode's page
// header or full mode's Chat header) and the strip above the conversation draws the group
// chips with one group's steps in a second row under its chip. A step opens its detail with the
// Tasks attached to it; a rewritten plan shows without a reload; a Session without a plan shows
// nothing. Screenshots go to FOXWARM_SCREENSHOT_DIR when set.

const shots = screenshotDir(import.meta.url)
const DESKTOP = { width: 1280, height: 800 }
const MOBILE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const modelsYaml = 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/\n    apiKey: synthetic-plan-provider\n    models: [wire]\n'

// The sidebar leaves out topics without messages, as these synthetic ones are, so a topic opens as
// the remembered one after a reload.
const topicKey = readFileSync(new URL('../src/simpleTopic.ts', import.meta.url), 'utf8').match(/SIMPLE_TOPIC_STORAGE_KEY = personalKey\('([^']+)'\)/)[1]
async function openSimpleTopic(page, id) {
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [topicKey, id])
  await page.reload()
  await waitForWebUiReady(page)
  await page.waitForSelector(`[data-simple-app] .foxwarm-chat-root[data-chat-session-id="${id}"]`, { timeout: 20_000 })
}
async function shot(page, name) {
  if (!shots) return
  await sleep(300)
  await page.screenshot({ path: join(shots, name + '.png') })
}

// Tasks attached to plan steps live in the fixture's Task store; Main creates the schema when
// the store opens, so this runs after Main started and after a Task read initialized the file.
function seedTasks(dataRoot, rows) {
  const db = new DatabaseSync(join(dataRoot, 'state', 'tasks.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout=5000')
    const insert = db.prepare(
      'INSERT INTO tasks(id,title,status,createdByKind,createdBySessionId,ownerSessionId,result,createdAt,updatedAt,completedAt,cancelledAt,planStep) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)'
    )
    for (const row of rows) {
      insert.run(
        row.id, row.title, row.status, row.createdByKind ?? 'session', row.createdBySessionId,
        row.ownerSessionId ?? null, row.result ?? null, row.createdAt, row.updatedAt ?? row.createdAt,
        row.completedAt ?? null, row.cancelledAt ?? null, row.planStep ?? null
      )
    }
  } finally {
    db.close()
  }
}

function plan({ reviewed = false, rev, summary } = {}) {
  return {
    schema: 'foxwarm.plan/1', rev: rev ?? (reviewed ? 2 : 1), updatedAt: '2026-01-02T03:04:05Z',
    title: 'Release checklist', status: reviewed ? 'running' : 'waiting',
    summary: summary ?? (reviewed ? 'Building the release' : 'Waiting for your review of the design'),
    groups: [{ id: 'design', label: 'Design', nodes: ['draft', 'review'] }, { id: 'ship', label: 'Ship', nodes: ['build', 'publish', 'finish'] }],
    nodes: [
      { id: 'draft', label: 'Draft the design', status: 'done', note: 'The design notes are ready' },
      reviewed
        ? { id: 'review', label: 'Review', status: 'done' }
        : { id: 'review', label: 'Review', status: 'waiting', note: 'Check the design notes', questionId: 'q-synthetic' },
      { id: 'build', label: 'Build', status: reviewed ? 'running' : 'pending' },
      { id: 'build~check', label: 'Smoke check', parent: 'build', status: 'pending' },
      { id: 'publish', label: 'Publish', status: 'pending' },
      { id: 'finish', label: 'Finish', status: 'pending' },
    ],
  }
}

function longPlan() {
  const node = (id, label, status, extra = {}) => ({ id, label, status, ...extra })
  return {
    schema: 'foxwarm.plan/1', rev: 1, updatedAt: '2026-01-02T03:04:05Z',
    title: 'Quarterly roadmap', status: 'running', summary: 'Working through the release stages',
    groups: [
      { id: 'setup', label: 'Setup', nodes: ['s1', 's2', 's3', 's4', 's5'] },
      { id: 'design', label: 'Design', nodes: ['d1', 'd2', 'd3'] },
      { id: 'build', label: 'Build', nodes: ['b1', 'b2', 'b3', 'b4', 'b5'] },
      { id: 'launch', label: 'Launch', nodes: ['l1', 'l2', 'l3', 'l4'] },
    ],
    nodes: [
      node('s1', 'Plan', 'done'), node('s1~notes', 'Notes', 'done', { parent: 's1' }), node('s1~scope', 'Scope', 'done', { parent: 's1' }),
      node('s2', 'Setup', 'done'), node('s3', 'Checks', 'done'), node('s4', 'Tools', 'done'), node('s5', 'Baseline', 'done'),
      node('d1', 'Draft', 'done'), node('d2', 'Review', 'running'), node('d3', 'Approve', 'pending'),
      node('b1', 'Code', 'pending'), node('b1~tests', 'Deploy the test environment to every staging region', 'pending', { parent: 'b1' }),
      node('b2', 'Build', 'pending'), node('b3', 'Check', 'pending'), node('b4', 'Package', 'pending'), node('b5', 'Sign', 'pending'),
      node('l1', 'Stage', 'done'), node('l1~verify', 'Verify', 'done', { parent: 'l1' }), node('l1~tell', 'Announce', 'done', { parent: 'l1' }),
      node('l2', 'Canary', 'done'), node('l3', 'Rollout', 'done'), node('l4', 'Close', 'done'),
      node('u1', 'Collect', 'done'), node('u2', 'Summarize', 'done'), node('u3', 'Archive', 'done'),
      node('u4', 'Follow up', 'pending'), node('u5', 'Report', 'pending'),
    ],
  }
}

function foldedPlan() {
  const node = (id, label) => ({ id, label, status: 'done' })
  return {
    schema: 'foxwarm.plan/1', rev: 1, updatedAt: '2026-01-02T03:04:05Z',
    title: 'Finished rollout', status: 'done', summary: 'All stages finished',
    groups: [
      { id: 'plan', label: 'Plan', nodes: ['p1', 'p2'] },
      { id: 'build', label: 'Build', nodes: ['b1', 'b2', 'b3', 'b4'] },
      { id: 'ship', label: 'Ship', nodes: ['s1', 's2', 's3', 's4'] },
    ],
    nodes: [
      node('p1', 'Scope'), node('p2', 'Design'),
      node('b1', 'Code'), node('b2', 'Tests'), node('b3', 'Package'), node('b4', 'Sign'),
      node('s1', 'Stage'), node('s2', 'Canary'), node('s3', 'Rollout'), node('s4', 'Close'),
    ],
  }
}

function widePlan() {
  const nodes = []
  for (let index = 1; index <= 10; index++) {
    nodes.push({ id: `w${index}`, label: `Workstream step ${String(index).padStart(2, '0')}`, status: index === 1 ? 'running' : 'pending' })
  }
  nodes.push({ id: 'w10~deploy', label: 'Deploy the test environment to every staging region', status: 'pending', parent: 'w10' })
  return {
    schema: 'foxwarm.plan/1', rev: 1, updatedAt: '2026-01-02T03:04:05Z',
    title: 'Wide attached step', status: 'running',
    groups: [{ id: 'flow', label: 'Flow', nodes: nodes.filter(node => !node.parent).map(node => node.id) }],
    nodes,
  }
}

const themeSelection = colorMode => JSON.stringify({ version: 3, themeId: 'foxwarm.default', lightThemeId: 'foxwarm.default', darkThemeId: 'foxwarm.default', colorMode })

test('a Session plan shows its status in the Session header and its steps with attached Tasks in simple and full mode, opens step details and follows rewrites', async () => {
  const fixture = await createHostFixture('session-plan', { jsonReflection: false })
  const route = id => '/api/sessions/' + encodeURIComponent(id)
  const writePlan = async (id, value) => {
    const file = join(fixture.work, 'plans', id + '.json')
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(value, null, 2))
  }
  const count = (page, selector) => page.$$eval(selector, items => items.length)
  const setTheme = async (page, colorMode) => {
    await page.evaluate(value => localStorage.setItem('foxwarm_theme_selection_v3', value), themeSelection(colorMode))
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
  }
  const headerStatus = (page, selector) => page.$eval(selector, element => ({
    status: element.querySelector('[data-plan-status]')?.dataset.planStatus ?? null,
    text: element.querySelector('[data-plan-status]')?.textContent ?? null,
    title: element.querySelector('[data-plan-status]')?.getAttribute('title') ?? null,
    aria: element.querySelector('[data-plan-status]')?.getAttribute('aria-label') ?? null,
    progress: element.querySelector('[data-plan-progress]')?.textContent ?? null,
    hasToggle: !!element.querySelector('[data-plan-toggle]'),
    expanded: element.querySelector('[data-plan-toggle]')?.getAttribute('aria-expanded') ?? null,
  }))
  try {
    await writeFile(fixture.modelPath, modelsYaml)
    await fixture.start()
    const topic = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'release' })).body.sessionId
    const worker = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'builder', parentSessionId: topic })).body.sessionId
    assert.equal((await fixture.api('POST', route(worker) + '/name', { name: 'Builder' })).status, 200)
    const plain = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'plain' })).body.sessionId
    assert.equal((await fixture.api('GET', route(topic) + '/plan')).status, 404)
    await writePlan(topic, plan())
    const view = await fixture.api('GET', route(topic) + '/plan')
    assert.equal(view.status, 200)
    assert.equal(view.body.plan.nodes.length, 6)
    // Tasks attached to plan steps: two on `draft` (one round each), one running on the still
    // pending `build`, a cancelled one on `publish`, and one another Session created.
    assert.equal((await fixture.api('GET', '/api/tasks')).status, 200)
    const now = Date.UTC(2026, 0, 2, 3, 0, 0)
    seedTasks(fixture.data, [
      { id: 'task-draft-1', title: 'Draft the design (first try)', status: 'completed', createdBySessionId: topic, ownerSessionId: worker, result: 'A first draft, replaced after review.', createdAt: now, completedAt: now + 60_000, planStep: 'draft' },
      { id: 'task-draft-2', title: 'Draft the design', status: 'completed', createdBySessionId: topic, ownerSessionId: worker, result: '# Design notes\n\n- Two steps\n- One review\n\n' + 'Details for the reviewer.\n\n'.repeat(8), createdAt: now + 120_000, completedAt: now + 180_000, planStep: 'draft' },
      { id: 'task-draft-other', title: 'Not on this plan', status: 'completed', createdBySessionId: worker, ownerSessionId: worker, result: 'From another Session', createdAt: now + 5_000, completedAt: now + 6_000, planStep: 'draft' },
      { id: 'task-build-1', title: 'Build the package', status: 'active', createdBySessionId: topic, ownerSessionId: worker, createdAt: now + 200_000, planStep: 'build' },
      { id: 'task-publish-old', title: 'Publish (cancelled)', status: 'cancelled', createdBySessionId: topic, ownerSessionId: worker, createdAt: now + 210_000, cancelledAt: now + 220_000, planStep: 'publish' },
    ])

    // Simple mode, desktop: the status is in the page header, the strip holds the group chips
    // with the current step's group expanded in a second row under its chip.
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    const page = await fixture.openApp()
    await page.setViewport(DESKTOP)
    // The newest topic has no plan: its header is unchanged and it shows no strip.
    await page.waitForSelector(`[data-simple-app] .foxwarm-chat-root[data-chat-session-id="${plain}"]`, { timeout: 15_000 })
    await sleep(1500)
    assert.equal(await count(page, '[data-plan-strip]'), 0)
    assert.equal(await count(page, '[data-plan-header]'), 0)
    const strip = `[data-plan-strip="${topic}"]`
    const header = `[data-simple-header] [data-plan-header="${topic}"]`
    const openTopic = id => openSimpleTopic(page, id)
    await openTopic(topic)
    await page.waitForSelector(`${strip} [data-plan-group-chip="design"]`, { timeout: 20_000 })
    await page.waitForSelector(`${header} [data-plan-status]`)

    const headerState = await headerStatus(page, header)
    assert.equal(headerState.status, 'waiting')
    assert.equal(headerState.text, 'Waiting for you')
    assert.equal(headerState.progress, '1 of 5 steps')
    assert.match(headerState.title, /Waiting for your review of the design/)
    assert.match(headerState.aria, /Waiting for your review of the design/)
    assert.equal(headerState.hasToggle, true)
    assert.equal(headerState.expanded, 'true')
    // The strip itself no longer shows the status badge, progress or summary.
    assert.equal(await count(page, `${strip} [data-plan-status]`), 0)
    assert.equal(await count(page, `${strip} [data-plan-progress]`), 0)
    assert.equal(await count(page, `${strip} [data-plan-summary-text]`), 0)
    assert.equal((await page.$eval(strip, element => element.textContent)).includes('Waiting for your review of the design'), false)

    // Group chips in one row; only the current step's group is expanded, its steps in the second row.
    assert.equal(await count(page, `${strip} [data-plan-group-chip]`), 2)
    assert.equal(await count(page, `${strip} [data-plan-group-chip="design"][data-plan-group-open][aria-expanded="true"]`), 1)
    assert.equal(await count(page, `${strip} [data-plan-group-chip="ship"][aria-expanded="false"]`), 1)
    assert.equal(await count(page, `${strip} [data-plan-group-chip="ship"][data-plan-group-open]`), 0)
    assert.equal(await count(page, `${strip} [data-plan-group-steps="design"] [data-plan-node]`), 2)
    assert.equal(await count(page, `${strip} [data-plan-group-steps="ship"]`), 0)
    assert.equal(await count(page, `${strip} [data-plan-node]`), 2)
    assert.equal(await page.$eval(`${strip} [aria-current="step"]`, element => element.dataset.planNode), 'review')
    assert.equal(await count(page, `${strip} [data-plan-group-chip="design"][aria-current="step"]`), 0)
    assert.equal(await page.$eval(`${strip} [data-plan-node="draft"] [data-plan-round]`, element => element.textContent), '×2')
    const secondRow = await page.evaluate(selector => {
      const root = document.querySelector(selector)
      const chip = root.querySelector('[data-plan-group-chip="design"]').getBoundingClientRect()
      const steps = root.querySelector('[data-plan-group-steps="design"]').getBoundingClientRect()
      const firstRow = root.querySelector('[data-plan-group-chip="design"]').getBoundingClientRect()
      return { chipLeft: chip.left, chipBottom: chip.bottom, firstTop: firstRow.top, stepsLeft: steps.left, stepsTop: steps.top }
    }, strip)
    assert(secondRow.stepsTop > secondRow.firstTop + 5, JSON.stringify(secondRow))
    assert(secondRow.stepsTop >= secondRow.chipBottom - 1, JSON.stringify(secondRow))
    assert(secondRow.stepsLeft >= secondRow.chipLeft - 1 && Math.abs(secondRow.stepsLeft - secondRow.chipLeft) <= 1, JSON.stringify(secondRow))

    // The header toggle hides and restores the step strip.
    await page.click(`${header} [data-plan-toggle]`)
    await page.waitForFunction(selector => !document.querySelector(selector), {}, strip)
    assert.equal(await count(page, '[data-plan-node]'), 0)
    await page.waitForFunction(selector => document.querySelector(selector + ' [data-plan-toggle]')?.getAttribute('aria-expanded') === 'false', {}, header)
    await page.click(`${header} [data-plan-toggle]`)
    await page.waitForSelector(`${strip} [data-plan-group-chip="design"]`)
    await page.waitForFunction(selector => document.querySelector(selector + ' [data-plan-toggle]')?.getAttribute('aria-expanded') === 'true', {}, header)

    // Clicking another group chip switches the expanded group; the collapsed current group
    // chip carries the current mark. Clicking the open chip collapses it (none expanded).
    await page.click(`${strip} [data-plan-group-chip="ship"]`)
    await page.waitForSelector(`${strip} [data-plan-group-steps="ship"] [data-plan-node="build"]`)
    assert.equal(await count(page, `${strip} [data-plan-group-steps="design"]`), 0)
    assert.equal(await count(page, `${strip} [data-plan-group-steps="ship"] [data-plan-node]`), 4)
    assert.equal(await page.$eval(`${strip} [aria-current="step"]`, element => element.dataset.planGroupChip), 'design')
    assert.equal(await count(page, `${strip} [data-plan-node="publish"] [data-plan-round]`), 0)
    assert.equal(await count(page, `${strip} [data-plan-node="build"] [data-plan-task-active]`), 1)
    await page.click(`${strip} [data-plan-group-chip="ship"]`)
    await page.waitForFunction(selector => !document.querySelector(selector + ' [data-plan-group-steps]'), {}, strip)
    assert.equal(await count(page, `${strip} [data-plan-node]`), 0)
    assert.equal(await page.$eval(`${strip} [aria-current="step"]`, element => element.dataset.planGroupChip), 'design')
    await page.click(`${strip} [data-plan-group-chip="design"]`)
    await page.waitForSelector(`${strip} [data-plan-group-steps="design"] [data-plan-node="review"]`)

    // A step's detail lists the Tasks attached to it, in rounds, with the result summary.
    await page.click(`${strip} [data-plan-node="draft"]`)
    await page.waitForSelector('[data-plan-detail="draft"] [data-plan-task="task-draft-2"]')
    assert.equal(await count(page, '[data-plan-detail="draft"] [data-plan-task]'), 2)
    assert.deepEqual(
      await page.$$eval('[data-plan-detail="draft"] [data-plan-task-title]', items => items.map(item => item.textContent)),
      ['Draft the design (first try)', 'Draft the design']
    )
    assert.deepEqual(
      await page.$$eval('[data-plan-detail="draft"] [data-plan-task-round]', items => items.map(item => item.textContent)),
      ['Round 1', 'Round 2']
    )
    assert.equal(await count(page, '[data-plan-task="task-draft-other"]'), 0)
    assert.equal(await count(page, `[data-plan-task="task-draft-2"] [data-plan-task-session="${worker}"]`), 1)
    assert.match(await page.$eval('[data-plan-task-result="task-draft-2"]', element => element.textContent), /Two steps/)
    const toggle = '[data-plan-task="task-draft-2"] [data-plan-task-result-toggle]'
    await page.waitForSelector(toggle)
    assert.equal(await page.$eval(toggle, element => element.getAttribute('aria-expanded')), 'false')
    await page.click(toggle)
    assert.equal(await page.$eval(toggle, element => element.getAttribute('aria-expanded')), 'true')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-plan-detail]'))

    // A waiting review offers the answer.
    await page.click(`${strip} [data-plan-node="review"]`)
    await page.waitForSelector('[data-plan-detail="review"] [data-plan-answer="q-synthetic"]')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-plan-detail]'))

    // A Task's owning Session opens read-only; a step without Tasks says so.
    await page.click(`${strip} [data-plan-group-chip="ship"]`)
    await page.waitForSelector(`${strip} [data-plan-group-steps="ship"] [data-plan-node="build"]`)
    await page.click(`${strip} [data-plan-node="build"]`)
    await page.waitForSelector('[data-plan-detail="build"] [data-plan-task="task-build-1"]')
    await page.click(`[data-plan-task-session="${worker}"]`)
    await page.waitForSelector(`[data-child-view="${worker}"]`)
    await page.click('[data-child-view-close]')
    await page.waitForFunction(() => !document.querySelector('[data-child-view]'))
    await page.click(`${strip} [data-plan-node="finish"]`)
    await page.waitForSelector('[data-plan-detail="finish"] [data-plan-tasks-empty]')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('[data-plan-detail]'))

    // A rewritten plan shows without a reload: the current step moves to the Ship group, so
    // the expanded group follows it, and the header status, progress and summary update.
    await page.click(`${strip} [data-plan-group-chip="design"]`)
    await page.waitForSelector(`${strip} [data-plan-group-steps="design"] [data-plan-node="review"]`)
    await writePlan(topic, plan({ reviewed: true }))
    await page.waitForSelector(`${strip} [data-plan-group-steps="ship"] [data-plan-node="build"][data-plan-node-status="running"]`, { timeout: 25_000 })
    assert.equal(await count(page, `${strip} [data-plan-group-chip="design"][data-plan-group-open]`), 0)
    assert.equal(await count(page, `${strip} [data-plan-group-chip="ship"][data-plan-group-open]`), 1)
    assert.equal(await page.$eval(`${strip} [aria-current="step"]`, element => element.dataset.planNode), 'build')
    assert.equal(await count(page, `${strip} [data-plan-node="build"] [data-plan-task-active]`), 0)
    const reviewedHeader = await headerStatus(page, header)
    assert.equal(reviewedHeader.status, 'running')
    assert.equal(reviewedHeader.text, 'In progress')
    assert.equal(reviewedHeader.progress, '2 of 5 steps')
    assert.match(reviewedHeader.title, /Building the release/)
    await writePlan(topic, plan())
    await page.waitForSelector(`${strip} [data-plan-group-steps="design"] [data-plan-node="review"][data-plan-node-status="waiting"]`, { timeout: 25_000 })

    // A plan refresh that keeps the current step in the same group keeps the user's choice.
    await page.click(`${strip} [data-plan-group-chip="ship"]`)
    await page.waitForSelector(`${strip} [data-plan-group-steps="ship"] [data-plan-node="build"]`)
    await writePlan(topic, plan({ rev: 3, summary: 'Waiting again on your review' }))
    await page.waitForFunction(selector => document.querySelector(selector + ' [data-plan-status]')?.getAttribute('title')?.includes('Waiting again on your review'), {}, header)
    assert.equal(await count(page, `${strip} [data-plan-group-chip="ship"][data-plan-group-open]`), 1)
    assert.equal(await count(page, `${strip} [data-plan-group-chip="design"][data-plan-group-open]`), 0)
    assert.equal(await page.$eval(`${strip} [aria-current="step"]`, element => element.dataset.planGroupChip), 'design')
    await page.click(`${strip} [data-plan-group-chip="design"]`)
    await page.waitForSelector(`${strip} [data-plan-group-steps="design"] [data-plan-node="review"]`)
    await writePlan(topic, plan())
    await page.waitForFunction(selector => document.querySelector(selector + ' [data-plan-status]')?.getAttribute('title')?.includes('Waiting for your review of the design'), {}, header)
    // The status follows the topic title instead of sitting at the far end of the header.
    const titleGap = await page.$eval('[data-simple-header]', element => element.querySelector('[data-plan-header]').getBoundingClientRect().left - element.querySelector('[data-simple-topic-title]').getBoundingClientRect().right)
    assert(titleGap >= 0 && titleGap <= 16, 'status follows the title: ' + titleGap)
    await shot(page, 'plan-simple-desktop-light-v5')

    // Simple mode, dark theme, desktop.
    await setTheme(page, 'dark')
    await openTopic(topic)
    await page.waitForSelector(`${strip} [data-plan-group-chip="design"]`, { timeout: 20_000 })
    await page.waitForSelector(`${header} [data-plan-status]`)
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true)
    await shot(page, 'plan-simple-desktop-dark-v5')
    await setTheme(page, 'light')
    await openTopic(topic)
    await page.waitForSelector(`${strip} [data-plan-group-chip="design"]`, { timeout: 20_000 })

    // Simple mode, phone width: the header shows only the status badge; the strip keeps its
    // current-step chip that opens the list, and a step's Tasks there.
    await page.setViewport(MOBILE)
    await waitForWebUiReady(page)
    await page.waitForSelector(`${strip} [data-plan-summary]`)
    await page.waitForSelector(`${header} [data-plan-status]`)
    const mobileHeader = await headerStatus(page, header)
    assert.equal(mobileHeader.status, 'waiting')
    assert.equal(mobileHeader.text, 'Waiting for you')
    assert.equal(mobileHeader.hasToggle, false)
    assert.equal(mobileHeader.progress, null)
    assert.equal(await count(page, `${header} [data-plan-toggle]`), 0)
    assert.equal(await count(page, `${header} [data-plan-progress]`), 0)
    assert.equal(await page.$eval(`${strip} [data-plan-current]`, element => element.textContent), 'Review')
    assert.match(await page.$eval(`${strip} [data-plan-summary]`, element => element.textContent), /1 of 5 steps/)
    // Simple mode's page header is not floating, so the strip sits right below it.
    const stripGap = await page.$eval(strip, element => element.getBoundingClientRect().top - document.querySelector('[data-simple-header]').getBoundingClientRect().bottom)
    assert(Math.abs(stripGap) <= 2, 'strip starts below the page header: ' + stripGap)
    await shot(page, 'plan-mobile-v5')
    await page.click(`${strip} [data-plan-summary]`)
    await page.waitForSelector('[data-plan-sheet] [data-plan-list]')
    assert.equal(await count(page, '[data-plan-sheet] [data-plan-node]'), 6)
    assert.equal((await page.$eval('[data-plan-sheet]', element => element.textContent)).includes('Release checklist'), false)
    assert.equal(await count(page, '[data-plan-sheet] [data-plan-title]'), 0)
    await page.click('[data-plan-sheet] [data-plan-node="draft"]')
    await page.waitForSelector('[data-plan-sheet] [data-plan-task="task-draft-2"]')
    assert.equal(await count(page, '[data-plan-sheet] [data-plan-task]'), 2)
    await page.click('[data-plan-sheet] [data-plan-close]')

    // Full mode: the status sits in the Chat header, the strip above the conversation, with
    // "Open task" for a Task row.
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'full' })).status, 200)
    await page.setViewport(DESKTOP)
    await page.reload({ waitUntil: 'networkidle0' })
    await waitForWebUiReady(page)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), topic)
    const root = `.foxwarm-chat-root[data-chat-session-id="${topic}"]`
    const fullStrip = `${root} ${strip}`
    const fullHeader = `${root} [data-plan-header="${topic}"]`
    await page.waitForSelector(`${fullStrip} [data-plan-group-chip="design"]`, { timeout: 20_000 })
    await page.waitForSelector(`${fullHeader} [data-plan-status]`)
    const fullHeaderState = await headerStatus(page, fullHeader)
    assert.equal(fullHeaderState.status, 'waiting')
    assert.equal(fullHeaderState.text, 'Waiting for you')
    assert.equal(fullHeaderState.progress, '1 of 5 steps')
    assert.match(fullHeaderState.title, /Waiting for your review of the design/)
    assert.equal(fullHeaderState.expanded, 'true')
    assert.equal(await count(page, `${fullStrip} [data-plan-status]`), 0)
    assert.equal(await count(page, `${fullStrip} [data-plan-progress]`), 0)
    assert.equal(await count(page, `${fullStrip} [data-plan-group-chip]`), 2)
    assert.equal(await count(page, `${fullStrip} [data-plan-group-steps="design"] [data-plan-node]`), 2)
    assert.equal(await count(page, `${fullStrip} [data-plan-node]`), 2)
    assert.equal(await page.$eval(`${fullStrip} [aria-current="step"]`, element => element.dataset.planNode), 'review')
    const fullSecondRow = await page.evaluate(selector => {
      const root = document.querySelector(selector)
      const chip = root.querySelector('[data-plan-group-chip="design"]').getBoundingClientRect()
      const steps = root.querySelector('[data-plan-group-steps="design"]').getBoundingClientRect()
      return { chipLeft: chip.left, chipBottom: chip.bottom, stepsLeft: steps.left, stepsTop: steps.top }
    }, fullStrip)
    assert(fullSecondRow.stepsTop >= fullSecondRow.chipBottom - 1, JSON.stringify(fullSecondRow))
    assert(fullSecondRow.stepsLeft >= fullSecondRow.chipLeft - 1 && Math.abs(fullSecondRow.stepsLeft - fullSecondRow.chipLeft) <= 1, JSON.stringify(fullSecondRow))
    await shot(page, 'plan-full-desktop-light-v5')
    // The full-mode header toggle hides and restores the strip.
    await page.click(`${fullHeader} [data-plan-toggle]`)
    await page.waitForFunction(selector => !document.querySelector(selector), {}, fullStrip)
    await page.waitForFunction(selector => document.querySelector(selector + ' [data-plan-toggle]')?.getAttribute('aria-expanded') === 'false', {}, fullHeader)
    await page.click(`${fullHeader} [data-plan-toggle]`)
    await page.waitForSelector(`${fullStrip} [data-plan-group-chip="design"]`)
    await page.waitForFunction(selector => document.querySelector(selector + ' [data-plan-toggle]')?.getAttribute('aria-expanded') === 'true', {}, fullHeader)

    await page.click(`${fullStrip} [data-plan-node="draft"]`)
    await page.waitForSelector('[data-plan-detail="draft"] [data-plan-task="task-draft-2"]')
    assert.equal(await count(page, '[data-plan-detail="draft"] [data-plan-task-open="task-draft-2"]'), 1)
    await page.click('[data-plan-detail="draft"] [data-plan-task-open="task-draft-2"]')
    await page.waitForSelector('.tasks-detail-title')
    assert.equal(await page.$eval('.tasks-detail-title', element => element.textContent), 'Draft the design')
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), topic)
    await page.waitForSelector(`${fullStrip} [data-plan-group-chip="design"]`, { timeout: 20_000 })
    await page.click(`${fullStrip} [data-plan-group-chip="ship"]`)
    await page.waitForSelector(`${fullStrip} [data-plan-group-steps="ship"] [data-plan-node="build"]`)
    await page.click(`${fullStrip} [data-plan-node="build"]`)
    await page.click(`[data-plan-task-session="${worker}"]`)
    await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${worker}"]`, { timeout: 15_000 })
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), plain)
    await page.waitForSelector(`.foxwarm-chat-root[data-chat-session-id="${plain}"]`)
    await sleep(1500)
    assert.equal(await count(page, `.foxwarm-chat-root[data-chat-session-id="${plain}"] [data-plan-strip]`), 0)
    assert.equal(await count(page, `.foxwarm-chat-root[data-chat-session-id="${plain}"] [data-plan-header]`), 0)

    // Full mode, dark theme, desktop.
    await setTheme(page, 'dark')
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), topic)
    await page.waitForSelector(`${fullStrip} [data-plan-group-chip="design"]`, { timeout: 20_000 })
    await page.waitForSelector(`${fullHeader} [data-plan-status]`)
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true)
    await shot(page, 'plan-full-desktop-dark-v5')

    await page.setViewport(MOBILE)
    await waitForWebUiReady(page)
    await page.evaluate(id => window.foxwarmTest.switchToSession(id), topic)
    await page.waitForSelector(`${fullStrip} [data-plan-summary]`, { timeout: 20_000 })
    await page.waitForSelector(`${fullHeader} [data-plan-status]`)
    const mobileFullHeader = await headerStatus(page, fullHeader)
    assert.equal(mobileFullHeader.status, 'waiting')
    assert.equal(mobileFullHeader.hasToggle, false)
    assert.equal(mobileFullHeader.progress, null)
    // The strip starts below the floating phone header instead of under it.
    const layout = await page.evaluate(sel => {
      const strip = document.querySelector(sel), header = strip.parentElement.querySelector('.mobile-chat-floating-header')
      return { strip: strip.getBoundingClientRect().top, header: header ? header.getBoundingClientRect().bottom : 0 }
    }, fullStrip)
    assert(layout.strip >= layout.header - 1, JSON.stringify(layout))
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})

test('group chips expand one group at a time, attached steps overflow the second row and ungrouped runs still fold', async () => {
  const fixture = await createHostFixture('session-plan-long', { jsonReflection: false })
  const writePlan = async (id, value) => {
    const file = join(fixture.work, 'plans', id + '.json')
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(value, null, 2))
  }
  const count = (page, selector) => page.$$eval(selector, items => items.length)
  try {
    await writeFile(fixture.modelPath, modelsYaml)
    await fixture.start()
    const short = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'short-plan' })).body.sessionId
    const roadmap = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'roadmap' })).body.sessionId
    const folded = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'folded' })).body.sessionId
    const wide = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'wide' })).body.sessionId
    await writePlan(short, plan())
    await writePlan(roadmap, longPlan())
    await writePlan(folded, foldedPlan())
    await writePlan(wide, widePlan())
    assert.equal((await fixture.api('POST', '/api/webui/settings', { mode: 'simple' })).status, 200)
    const page = await fixture.openApp()
    await page.setViewport(DESKTOP)
    const openTopic = id => openSimpleTopic(page, id)

    // Short plan: both groups are chips, only the current step's group is expanded.
    await openTopic(short)
    const shortStrip = `[data-plan-strip="${short}"]`
    await page.waitForSelector(`${shortStrip} [data-plan-group-chip="design"]`, { timeout: 20_000 })
    assert.equal(await count(page, `${shortStrip} [data-plan-group-chip]`), 2)
    assert.equal(await count(page, `${shortStrip} [data-plan-group-chip="design"][data-plan-group-open]`), 1)
    assert.equal(await count(page, `${shortStrip} [data-plan-group-chip="ship"][data-plan-group-open]`), 0)
    assert.equal(await count(page, `${shortStrip} [data-plan-node]`), 2)

    // All-done plan: the current step's group (the last) is expanded, its last step ringed.
    await openTopic(folded)
    const foldedStrip = `[data-plan-strip="${folded}"]`
    await page.waitForSelector(`${foldedStrip} [data-plan-group-chip="ship"]`, { timeout: 20_000 })
    assert.equal(await count(page, `${foldedStrip} [data-plan-group-chip]`), 3)
    assert.equal(await count(page, `${foldedStrip} [data-plan-group-chip="ship"][data-plan-group-open]`), 1)
    assert.equal(await count(page, `${foldedStrip} [data-plan-group-steps="ship"] [data-plan-node]`), 4)
    assert.equal(await count(page, `${foldedStrip} [data-plan-node]`), 4)
    assert.equal(await page.$eval(`${foldedStrip} [aria-current="step"]`, element => element.dataset.planNode), 's4')
    assert.equal(await count(page, `${foldedStrip} [data-plan-group-chip][aria-current="step"]`), 0)

    // Long plan: one row of group chips and ungrouped runs, the current step's group below its chip.
    await openTopic(roadmap)
    const strip = `[data-plan-strip="${roadmap}"]`
    await page.waitForSelector(`${strip} [data-plan-group-chip="design"]`, { timeout: 20_000 })
    assert.equal(await count(page, `${strip} [data-plan-group-chip]`), 4)
    assert.equal(await count(page, `${strip} [data-plan-group-chip="design"][data-plan-group-open]`), 1)
    assert.equal(await count(page, `${strip} [data-plan-group-steps="design"] [data-plan-node]`), 3)
    assert.equal(await count(page, `${strip} [data-plan-node]`), 3)
    assert.equal(await count(page, `${strip} [data-plan-run]`), 2)
    assert.equal(await page.$eval(`${strip} [data-plan-run]`, element => element.dataset.planRunCount), '3')
    assert.deepEqual(await page.$$eval(`${strip} [data-plan-run]`, items => items.map(item => item.textContent)), ['3 steps done', '2 more steps'])
    assert.equal(await page.$eval(`${strip} [aria-current="step"]`, element => element.dataset.planNode), 'd2')
    assert.equal(await count(page, `${strip} [data-plan-group="design"] [data-plan-group-chip="design"]`), 1)
    assert.equal(await count(page, `${strip} [data-plan-group-panel]`), 0)
    const layout = await page.evaluate(selector => {
      const scroller = document.querySelector(selector + ' [data-plan-steps]')
      const current = document.querySelector(selector + ' [aria-current="step"]')
      const box = scroller.getBoundingClientRect(), item = current.getBoundingClientRect()
      const row = scroller.firstElementChild
      const tops = [...row.children].filter(el => el.matches('[data-plan-group], [data-plan-run]')).map(el => el.getBoundingClientRect().top)
      return { scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth, left: item.left - box.left, right: box.right - item.right, tops }
    }, strip)
    assert(layout.scrollWidth <= layout.clientWidth, JSON.stringify(layout))
    assert(layout.left >= 0 && layout.right >= 0, JSON.stringify(layout))
    assert(layout.tops.length >= 5 && Math.max(...layout.tops) - Math.min(...layout.tops) <= 2, JSON.stringify(layout))

    // Clicking another group chip switches the expanded group and keeps its chip in place;
    // clicking the open chip collapses it (none expanded), leaving the current chip marked.
    const setupLeft = await page.$eval(`${strip} [data-plan-group-chip="setup"]`, element => element.getBoundingClientRect().left)
    await page.click(`${strip} [data-plan-group-chip="setup"]`)
    await page.waitForSelector(`${strip} [data-plan-group-steps="setup"] [data-plan-node="s1"]`)
    assert.equal(await count(page, `${strip} [data-plan-group-steps="setup"] [data-plan-node]`), 7)
    assert.equal(await count(page, `${strip} [data-plan-node]`), 7)
    assert.equal(await count(page, `${strip} [data-plan-group-chip="setup"][data-plan-group-open][aria-expanded="true"]`), 1)
    assert.equal(await count(page, `${strip} [data-plan-group-chip="design"][data-plan-group-open]`), 0)
    assert.equal(await count(page, `${strip} [data-plan-group-steps="design"]`), 0)
    assert.equal(await page.$eval(`${strip} [aria-current="step"]`, element => element.dataset.planGroupChip), 'design')
    const setupOpen = await page.$eval(`${strip} [data-plan-group-chip="setup"]`, element => ({
      open: element.hasAttribute('data-plan-group-open'), expanded: element.getAttribute('aria-expanded'), left: element.getBoundingClientRect().left,
    }))
    assert.equal(setupOpen.open, true)
    assert.equal(setupOpen.expanded, 'true')
    assert(Math.abs(setupOpen.left - setupLeft) <= 1, JSON.stringify({ setupLeft, setupOpen }))
    await page.click(`${strip} [data-plan-group-chip="setup"]`)
    await page.waitForFunction(selector => !document.querySelector(selector + ' [data-plan-group-steps]'), {}, strip)
    assert.equal(await count(page, `${strip} [data-plan-node]`), 0)
    assert.equal(await page.$eval(`${strip} [aria-current="step"]`, element => element.dataset.planGroupChip), 'design')
    await page.click(`${strip} [data-plan-group-chip="design"]`)
    await page.waitForSelector(`${strip} [data-plan-group-steps="design"] [data-plan-node="d2"]`)

    // An attached step wider than its host overflows right without widening the row spacing.
    const buildLeft = await page.$eval(`${strip} [data-plan-group-chip="build"]`, element => element.getBoundingClientRect().left)
    await page.click(`${strip} [data-plan-group-chip="build"]`)
    await page.waitForSelector(`${strip} [data-plan-group-steps="build"] [data-plan-node="b1~tests"]`)
    const buildOpen = await page.$eval(`${strip} [data-plan-group-chip="build"]`, element => ({
      open: element.hasAttribute('data-plan-group-open'), left: element.getBoundingClientRect().left,
    }))
    assert.equal(buildOpen.open, true)
    assert(Math.abs(buildOpen.left - buildLeft) <= 1, JSON.stringify({ buildLeft, buildOpen }))
    const attached = await page.evaluate(selector => {
      const chip = id => document.querySelector(`${selector} [data-plan-node="${id}"]`).getBoundingClientRect()
      const host = chip('b1'), child = chip('b1~tests'), b2 = chip('b2'), b3 = chip('b3'), b4 = chip('b4')
      return {
        hostWidth: host.width, attachedWidth: child.width, leftDiff: Math.abs(host.left - child.left), overhang: child.right - host.right,
        g12: b2.left - host.right, g23: b3.left - b2.right, g34: b4.left - b3.right,
      }
    }, strip)
    assert(attached.attachedWidth > attached.hostWidth + 20, JSON.stringify(attached))
    assert(attached.leftDiff <= 1, JSON.stringify(attached))
    assert(attached.overhang > 0, JSON.stringify(attached))
    assert(Math.abs(attached.g12 - attached.g23) <= 1, JSON.stringify(attached))
    assert(Math.abs(attached.g23 - attached.g34) <= 1, JSON.stringify(attached))

    // An ungrouped run keeps its chip as the header of its opened steps and folds on click.
    await page.click(`${strip} [data-plan-run="run:done:u1"]`)
    await page.waitForSelector(`${strip} [data-plan-node="u1"]`)
    const openRun = await page.$eval(`${strip} [data-plan-run="run:done:u1"]`, element => ({
      open: element.hasAttribute('data-plan-run-open'), expanded: element.getAttribute('aria-expanded'),
    }))
    assert.equal(openRun.open, true)
    assert.equal(openRun.expanded, 'true')
    assert.equal(await count(page, `${strip} [data-plan-run-panel="run:done:u1"]`), 1)
    await page.click(`${strip} [data-plan-run="run:done:u1"]`)
    await page.waitForFunction(selector => !document.querySelector(selector + ' [data-plan-node="u1"]'), {}, strip)

    // A wide group's second row scrolls with the strip: the current step is in view, the
    // overflowing attached step at the right end is reachable, and an edge fades when hidden.
    await openTopic(wide)
    const wideStrip = `[data-plan-strip="${wide}"]`
    await page.waitForSelector(`${wideStrip} [data-plan-node="w10~deploy"]`, { timeout: 20_000 })
    await page.waitForSelector(`${wideStrip} [data-plan-steps][data-plan-scroll-right]`)
    assert.equal(await page.$eval(`${wideStrip} [aria-current="step"]`, element => element.dataset.planNode), 'w1')
    const scroll = await page.evaluate(selector => {
      const scroller = document.querySelector(selector + ' [data-plan-steps]')
      const box = scroller.getBoundingClientRect()
      const current = scroller.querySelector('[aria-current="step"]').getBoundingClientRect()
      const host = scroller.querySelector('[data-plan-node="w10"]').getBoundingClientRect()
      const attached = scroller.querySelector('[data-plan-node="w10~deploy"]').getBoundingClientRect()
      const result = {
        scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth,
        currentLeft: current.left - box.left, currentRight: box.right - current.right,
        rightInContent: attached.right - box.left + scroller.scrollLeft,
        hostWidth: host.width, attachedWidth: attached.width, leftDiff: Math.abs(host.left - attached.left),
      }
      scroller.scrollLeft = scroller.scrollWidth
      const after = scroller.querySelector('[data-plan-node="w10~deploy"]').getBoundingClientRect()
      result.visibleLeft = after.left - box.left
      result.visibleRight = box.right - after.right
      return result
    }, wideStrip)
    assert(scroll.scrollWidth > scroll.clientWidth, JSON.stringify(scroll))
    assert(scroll.currentLeft >= -1 && scroll.currentRight >= -1, JSON.stringify(scroll))
    assert(scroll.rightInContent <= scroll.scrollWidth + 1, JSON.stringify(scroll))
    assert(scroll.attachedWidth > scroll.hostWidth + 20, JSON.stringify(scroll))
    assert(scroll.leftDiff <= 1, JSON.stringify(scroll))
    assert(scroll.visibleLeft >= -1 && scroll.visibleRight >= -1, JSON.stringify(scroll))
    await page.waitForSelector(`${wideStrip} [data-plan-steps][data-plan-scroll-left]`)
  } catch (error) {
    await fixture.retainDiagnostics()
    throw error
  } finally {
    await fixture.cleanup()
  }
})
