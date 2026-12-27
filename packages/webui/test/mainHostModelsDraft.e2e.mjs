// Models is a single, page-local document across its Overview, YAML editor and Workbench hosts.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import test from 'node:test'
import { chooseManagementSection, createHostFixture, sleep, until } from './mainHostFixture.mjs'
import { chooseModelOption } from './selectDriver.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const models = `default: local/model-1
providers:
  local:
    providerType: openai-responses
    baseUrl: http://127.0.0.1:9/v1
    apiKey: synthetic-key
    models: [${Array.from({ length: 24 }, (_, i) => `model-${i + 1}`).join(', ')}]
`
const bar = '[data-models-save-bar]'
const yaml = '#setup-panel-models [role="textbox"]'
const config = '#setup-panel-config [role="textbox"]'
const dirty = '[data-models-unsaved]'
const detached = '[data-management-center="detached"]'
const center = '[data-management-center="center"]'
const save = `${bar} [data-save-bar-save]`
const close = id => `[data-workbench-tab-close="${id}"], [data-tab-id="${id}"] button[aria-label="Close tab"]`

// Models rechecks its draft a moment after it is shown again and disables Add while that runs, so a
// click aimed at Add just before is lost. Wait for the check before acting there.
async function shownModels(page, open) {
  const checked = page.waitForResponse(response => response.url().endsWith('/api/setup/models/effective'))
  await open()
  await checked
}

async function assertBelowHeaders(page) {
  const { top, bottoms } = await page.evaluate(() => {
    const shown = [...document.querySelectorAll('[data-tab-id], [data-content-header-title]')].filter(node => node.getClientRects().length)
    return { top: document.querySelector('[data-models-draft-notice]').getBoundingClientRect().top,
      bottoms: shown.map(node => (node.closest('.border-b') ?? node).getBoundingClientRect().bottom) }
  })
  assert.ok(bottoms.length && bottoms.every(bottom => bottom <= top), `notice at ${top} covers a header ending at ${Math.max(...bottoms)}`)
}

async function assertNothingUnderNotices(page) {
  await sleep(300)
  const covered = await page.evaluate(() => {
    const stack = document.querySelector('[data-notice-stack]'), box = stack.getBoundingClientRect()
    return [...document.querySelectorAll('button, a[href], input, [data-session-id]')].filter(node => {
      const rect = node.getBoundingClientRect()
      return !stack.contains(node) && rect.width && rect.height && rect.top < box.bottom && rect.bottom > box.top
        && getComputedStyle(node).visibility !== 'hidden'
    }).map(node => node.outerHTML.slice(0, 120))
  })
  assert.deepEqual(covered, [])
}

async function checkScroll(page) {
  const state = await page.evaluate(() => {
    const scroller = document.querySelector('[data-models-scroll]')
    const action = document.querySelector('[data-models-save-bar] [data-save-bar-save]')
    const last = document.querySelector('[data-add-alias-btn]')
    const reachable = element => {
      const rect = element.getBoundingClientRect()
      return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
    }
    scroller.scrollTop = 0
    const top = action.getBoundingClientRect().top
    const startVisible = reachable(action)
    scroller.scrollTop = scroller.scrollHeight
    return { startVisible, endVisible: reachable(action), lastReachable: reachable(last),
      moved: action.getBoundingClientRect().top !== top, long: scroller.scrollTop > 400 }
  })
  assert.deepEqual(state, { startVisible: true, endVisible: true, lastReachable: true, moved: false, long: true })
}

test('Model defaults edit the draft, use allowed effort levels and apply to an unpinned session', async () => {
  const fixture = await createHostFixture('session-model-defaults')
  try {
    await writeFile(fixture.modelPath, `default: local/alpha # preserve
defaultChildModel: retired/model
providers:
  local:
    models:
      - alpha
      - { id: beta, effort: { allowed: [none, low], default: low } }
  worker: local/beta
`)
    await fixture.start()
    const id = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'unpinned' })).body.sessionId
    const page = await fixture.openApp()
    await page.click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'models')
    const popup = '[data-model-selector-popup]'
    const filter = `${popup} input[type="search"]`
    const slider = `${popup} input[type="range"]:enabled`
    const effort = async (trigger, key, max) => {
      await page.click(trigger)
      // The first frame focuses the filter, even if the slider is already enabled.
      await page.waitForSelector(`${filter}:focus`)
      await page.waitForSelector(slider)
      assert.equal(await page.$eval(slider, el => el.max), max)
      await page.focus(slider)
      await page.keyboard.press(key)
      await page.keyboard.press('Escape')
      await page.waitForSelector(popup, { hidden: true })
      await page.waitForSelector('[data-provider-add-models="local"]:enabled', { visible: true })
    }
    await page.waitForSelector('[data-provider-add-models="local"]:enabled', { visible: true })
    await page.waitForSelector('[data-overview-default-model]', { visible: true })
    assert.match(await page.$eval('[data-model-keys] [role="status"]', el => el.textContent), /retired\/model/)
    await effort('[data-overview-default-model]', 'End', '5')
    await page.click('[data-overview-child-model]')
    await page.waitForSelector(`${filter}:focus`)
    await page.type(filter, 'worker')
    await page.keyboard.press('Enter')
    await page.waitForSelector(`${popup}`, { hidden: true })
    await effort('[data-overview-child-model]', 'Home', '1')
    assert.doesNotMatch(await readFile(fixture.modelPath, 'utf8'), /defaultEffort/)
    await page.click(save)
    await page.waitForSelector(`${bar} [role="status"]`)
    const saved = await readFile(fixture.modelPath, 'utf8')
    for (const line of ['default: local/alpha # preserve', 'defaultEffort: max', 'defaultChildModel: worker', 'defaultChildEffort: none']) assert.ok(saved.includes(line), saved)
    const state = (await fixture.api('GET', `/api/sessions/${encodeURIComponent(id)}/state`)).body.session
    assert.equal(state.effectiveEffort, 'max')
    assert.equal(state.effectiveChildModelKey, 'worker')
    assert.equal(state.effectiveChildEffort, 'none')
    await page.waitForSelector('[data-provider-add-models="local"]:enabled')
    await chooseModelOption(page, '[data-overview-child-model]', '__default__')
    await effort('[data-overview-child-model]', 'End', '5')
    await chooseModelOption(page, '[data-overview-default-model]', 'local/beta')
    await page.click(save)
    // The unpinned Session moves too, so the save says so first; Cancel keeps the draft unsaved.
    await page.waitForSelector('[data-default-model-impact]')
    assert.match(await page.$eval('[data-default-model-impact]', el => el.textContent), /1 session will switch to the new model too/)
    assert.equal(await page.$('[data-impact-price]'), null, 'models without price data show no price')
    await page.click('[data-confirm-dialog-cancel]')
    await page.waitForSelector('[data-default-model-impact]', { hidden: true })
    assert.match(await readFile(fixture.modelPath, 'utf8'), /default: local\/alpha/)
    await page.waitForSelector(dirty)
    // The YAML editor and its keyboard save show the same confirmation.
    await page.click('[data-models-view="yaml"]')
    await page.waitForSelector(yaml, { visible: true })
    await page.focus(yaml)
    await page.keyboard.down('Control'); await page.keyboard.press('s'); await page.keyboard.up('Control')
    await page.waitForSelector('[data-default-model-impact]')
    await page.click('[data-confirm-dialog-confirm]')
    await page.waitForSelector(`${bar} [role="status"]`)
    await page.click('[data-models-view="overview"]')
    await page.waitForSelector('[data-provider-add-models="local"]:enabled', { visible: true })
    const switched = await readFile(fixture.modelPath, 'utf8')
    assert.match(switched, /defaultEffort: max/)
    assert.match(switched, /defaultChildEffort: max/)
    assert.doesNotMatch(switched, /defaultChildModel/)
    const updated = (await fixture.api('GET', `/api/sessions/${encodeURIComponent(id)}/state`)).body.session
    assert.equal(updated.effectiveEffort, 'low')
    assert.equal(updated.effectiveChildEffort, 'low')
    for (const trigger of ['[data-overview-default-model]', '[data-overview-child-model]']) {
      await page.click(trigger)
      await page.waitForSelector(slider)
      assert.deepEqual(await page.$eval(slider, el => [el.max, el.value]), ['5', '5'])
      await page.keyboard.press('Escape')
      await page.waitForSelector(popup, { hidden: true })
    }
    await chooseModelOption(page, '[data-overview-child-model]', 'worker')
    await page.click(save)
    await page.waitForSelector(`${bar} [role="status"]`)
    assert.match(await readFile(fixture.modelPath, 'utf8'), /defaultChildEffort: max/)
  } finally { await fixture.cleanup() }
})

test('An empty installed file has a baseline, and a completed save advances it even if typing continued', async () => {
  const fixture = await createHostFixture('models-empty-file')
  try {
    await writeFile(fixture.modelPath, '')
    await fixture.start()
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await fixture.openApp()
    await page.click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'models')
    await page.waitForSelector('[data-models-view="yaml"]')
    await page.click('[data-models-view="yaml"]')
    await page.waitForSelector(yaml, { visible: true })
    assert.equal(await page.$(dirty), null)
    const replace = async text => {
      await page.focus(yaml)
      await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control')
      await page.keyboard.sendCharacter(text)
    }
    await replace(models); await page.waitForSelector(dirty)
    await page.setRequestInterception(true)
    let pending
    page.on('request', request => {
      if (request.url().endsWith('/api/setup/models')) pending = request
      else void request.continue()
    })
    await page.click(save)
    await until(() => pending, 'save started')
    // Undo back to the original while the submitted document is in flight.
    await page.focus(yaml)
    await page.keyboard.down('Control'); await page.keyboard.press('z'); await page.keyboard.up('Control')
    await page.waitForSelector(dirty, { hidden: true })
    await pending.continue()
    await page.waitForSelector(`${save}:enabled`)
    assert.equal(await readFile(fixture.modelPath, 'utf8'), models)
    assert.ok(await page.$(dirty), 'the original is now different from the saved file')
    assert.equal(await page.$('[data-save-feedback="models"]'), null)
    await replace(models)
    await page.waitForSelector(dirty, { hidden: true })
  } finally { await fixture.cleanup() }
})

test('With platform models, the platform/own switch keeps the draft and Save, and the choice is remembered', { timeout: 90_000 }, async () => {
  const fixture = await createHostFixture('models-platform-switch')
  try {
    await fixture.start()
    await fixture.save(models)
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    await page.setViewport({ width: 1440, height: 850 })
    // File mode has no catalog; the page sees one as a hosted tenant would.
    const preview = Promise.withResolvers()
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (request.url().endsWith('/api/setup/models/effective')) {
        void preview.promise.then(() => request.continue())
      } else if (new URL(request.url()).pathname.endsWith('/api/platform-usage')) {
        void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({
          budgetUsd: 20, spentUsd: 1.5, periodStart: '2026-12-07T04:00:00Z', periodEnd: '2026-12-14T04:00:00Z',
          models: [{ key: 'cloud/gpt-6-luna', label: 'gpt-6-luna', contextLimit: 272000, defaultContextLimit: 272000, maxContextLimit: 272000, pricing: { cached: 0.01, input: 0.1, output: 0.5 } }],
        }) })
      } else void request.continue()
    })
    const dialogs = []
    page.on('dialog', dialog => { dialogs.push(dialog.type()); void dialog.dismiss() })
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const hidden = selector => page.waitForSelector(selector, { hidden: true })
    const click = async selector => { await visible(selector); await page.click(selector) }
    const pressed = source => `[data-models-source="${source}"][aria-pressed="true"]`

    await click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'models')
    // The platform view comes first; Overview/YAML and Save belong to the own models file.
    await visible(pressed('platform'))
    await visible('[data-platform-models] [data-platform-model="cloud/gpt-6-luna"] [data-model-mark="openai"]')
    await visible('[data-model-keys] [data-overview-default-model]')
    assert.equal(await page.$('[data-models-view]'), null)
    assert.equal(await page.$(bar), null)

    await click('[data-models-source="own"]')
    // A late preview populates the table above the trigger and rebuilds the same choices.
    // The open list must keep its scroll position and remain clickable in the viewport.
    await click('[data-overview-default-model]')
    const list = await visible('[data-model-selector-scroll]')
    const bottom = await list.evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop })
    assert.ok(bottom > 0)
    preview.resolve()
    await visible('[data-provider-add-models="local"]:enabled')
    assert.equal(await list.evaluate(node => node.scrollTop), bottom)
    assert.equal(await page.$('[data-platform-models]'), null)
    await chooseModelOption(page, '[data-overview-default-model]', 'local/model-2')
    await visible(dirty)
    await click('[data-models-view="yaml"]')
    await visible(yaml)

    // Switching away keeps the draft, shows Save with the unsaved mark and hides the editor.
    await click('[data-models-source="platform"]')
    await visible('[data-platform-models]')
    await visible(`${bar} ${dirty}`)
    await hidden(yaml)
    assert.equal(await page.$('[data-models-view]'), null)
    assert.equal(await page.$eval('[data-overview-default-model]', node => node.value), 'local/model-2')
    // The default model is reachable here too, including platform models.
    await chooseModelOption(page, '[data-overview-default-model]', 'cloud/gpt-6-luna')
    const contextField = '[data-platform-model="cloud/gpt-6-luna"] input'
    await page.type(contextField, '160000')
    await click('[data-models-source="own"]')
    await visible(yaml)
    assert.match(await page.$eval(yaml, node => node.textContent), /default: cloud\/gpt-6-luna/)
    assert.match(await page.$eval(yaml, node => node.textContent), /cloud\/gpt-6-luna: 160000/)
    await page.evaluate(() => location.reload())
    await until(() => dialogs.length > 0, 'browser asks before unloading')
    assert.deepEqual(dialogs.splice(0), ['beforeunload'])

    // Save from the platform view writes the tenant file.
    await click('[data-models-source="platform"]')
    await chooseModelOption(page, '[data-overview-default-model]', 'local/model-3')
    await click(save)
    // The platform view says what follows the default, like every other way to save it.
    await visible('[data-default-model-impact]')
    await click('[data-confirm-dialog-confirm]')
    await visible(`${bar} [role="status"]`); await hidden(dirty)
    assert.match(await readFile(fixture.modelPath, 'utf8'), /^default: local\/model-3$/m)

    // The last choice is browser-local and survives a reload.
    await click('[data-models-source="own"]')
    await page.reload()
    await waitForWebUiReady(page)
    await click('[data-sidebar-nav="management"]')
    await chooseManagementSection(page, 'models')
    await visible(pressed('own'))
    await visible('[data-provider-add-models="local"]')
    await click('[data-models-source="platform"]')
    await visible(contextField)
    assert.equal(await page.$eval(contextField, field => field.value), '160000')
    assert.deepEqual(dialogs, [])
  } finally { await fixture.cleanup() }
})

test('Models keeps its footer and draft across navigation, confirms destructive actions, and saves only the edited document', { timeout: 120_000 }, async () => {
  const fixture = await createHostFixture('models-draft')
  try {
    await fixture.start()
    await fixture.save(models)
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    const desktop = { width: 1440, height: 850 }
    await page.setViewport(desktop)
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const hidden = selector => page.waitForSelector(selector, { hidden: true })
    const click = async selector => { await visible(selector); await page.click(selector) }
    const choose = id => chooseManagementSection(page, id)
    const prepend = async (editor, text) => {
      await visible(editor); await page.focus(editor)
      await page.keyboard.down('Control'); await page.keyboard.press('Home'); await page.keyboard.up('Control')
      await page.keyboard.sendCharacter(text)
    }
    const dialogs = []
    let accept = false
    page.on('dialog', dialog => {
      dialogs.push(dialog.type())
      void (accept ? dialog.accept() : dialog.dismiss())
    })
    const expectConfirm = async (selector, discard = false) => {
      accept = discard
      await click(selector)
      await until(() => dialogs.length > 0, `confirm at ${selector}`, 3000)
      assert.deepEqual(dialogs.splice(0), ['confirm'])
      accept = false
    }
    await click('[data-sidebar-nav="management"]')
    await choose('config')
    await prepend(config, '# separate config draft\n')
    await page.$eval(config, editor => { window.configEditor = editor })
    await choose('models')
    await visible('[data-provider-add-models="local"]:enabled')
    await checkScroll(page)
    await chooseModelOption(page, '[data-overview-default-model]', 'local/model-2')
    await visible(dirty)
    await choose('appearance')
    await page.evaluate(() => window.foxwarmTest.switchToSession('main'))
    await page.waitForFunction(() => decodeURIComponent(location.hash).endsWith('main'))
    await hidden(center)
    await page.evaluate(() => { location.hash = 'tab/system:agents' })
    await visible('[data-setup-section="appearance"]')
    await page.click('[data-tab-id="system:agents"]', { button: 'right' })
    await expectConfirm('[data-context-menu-key="close-all"]')
    assert.ok(await page.$('[data-tab-id="chat:main"]'), 'cancelling the bulk close keeps the other tab')
    await choose('models'); await visible(dirty)
    await click('[data-management-open-beside]'); await visible(`${detached} ${dirty}`)
    await checkScroll(page)
    await choose('config'); await visible(config)
    assert.deepEqual(dialogs, [])
    await expectConfirm(close('manage:models'))
    await visible(dirty)
    await expectConfirm(`${detached} [data-setup-refresh]`)
    assert.equal(await page.$eval('[data-overview-default-model]', node => node.value), 'local/model-2')
    await expectConfirm(close('manage:models'), true)
    await hidden(detached)
    await visible(`${center}[data-management-nav-visible]`)
    assert.ok(await page.$eval(config, node => node === window.configEditor && node.textContent.includes('separate config draft')))
    await choose('models')
    await page.waitForFunction(() => document.querySelector('[data-overview-default-model]')?.value === 'local/model-1')
    assert.equal(await page.$(dirty), null)

    await click('[data-models-view="yaml"]')
    await prepend(yaml, '# preserved on cancel\n')
    await visible(dirty)
    await click('[data-management-open-beside]'); await visible(`${detached} ${dirty}`)
    await click(close('system:agents')); await hidden(center)
    await click('[data-management-move-back]'); await visible(`${center} ${dirty}`)
    assert.deepEqual(dialogs, [])
    await choose('overview')
    await expectConfirm(close('system:agents'))
    await choose('models'); await visible(yaml)
    assert.match(await page.$eval(yaml, node => node.textContent), /preserved on cancel/)
    await expectConfirm('[data-setup-refresh]', true)
    await hidden(dirty)
    assert.doesNotMatch(await page.$eval(yaml, node => node.textContent), /preserved on cancel/)

    // A rejected save must neither displace Save with an unbounded error nor clear protection.
    let reject = true
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (reject && request.url().endsWith('/api/setup/models') && request.method() === 'POST') {
        void request.respond({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'invalid-'.repeat(600) }) })
      } else void request.continue()
    })
    await prepend(yaml, '# retry the save\n')
    await click(save); await visible(`${bar} [role="alert"]`)
    assert.ok(await page.$eval(bar, node => {
      const feedback = node.querySelector('[role="alert"]')
      return feedback.scrollHeight > feedback.clientHeight && node.scrollWidth === node.clientWidth && node.clientHeight < 180
    }))
    await visible(dirty)
    await page.evaluate(() => location.reload())
    await until(() => dialogs.length > 0, 'browser asks before unloading')
    assert.deepEqual(dialogs.splice(0), ['beforeunload'])
    await expectConfirm(close('system:agents'))
    reject = false
    await click(save); await visible(`${bar} [role="status"]`); await hidden(dirty)
    assert.match(await readFile(fixture.modelPath, 'utf8'), /retry the save/)
    await click(close('system:agents')); await hidden(center)
    assert.deepEqual(dialogs, [])

    // Opening Models from phone home owns no Workbench tab. Keep it when widening the page.
    await page.setViewport({ width: 390, height: 844 })
    await page.evaluate(() => { location.hash = '' })
    await click('#mobile-tab-manage'); await choose('models')
    await visible('[data-provider-add-models="local"]:enabled')
    await checkScroll(page)
    await click('[data-models-view="yaml"]'); await prepend(yaml, '# edited on phone\n')
    await click('#mobile-tab-sessions'); await page.setViewport(desktop)
    await click('[data-sidebar-nav="management"]'); await choose('models'); await visible(yaml)
    assert.match(await page.$eval(yaml, node => node.textContent), /edited on phone/)
    await click('[data-global-ui-settings-split] button[aria-haspopup="dialog"]')
    await expectConfirm('[data-switch-simple-mode]')
    await visible(dirty)
    await expectConfirm('[data-switch-simple-mode]', true)
    await click('[data-simple-account-card]'); await click('[data-simple-menu-model]')
    await click('[data-models-view="yaml"]'); await prepend(yaml, '# simple mode\n')
    await expectConfirm('[data-simple-setup-close]')
    await visible(dirty)
    await expectConfirm('[data-simple-setup-close]', true); await hidden('[data-simple-setup]')
    assert.deepEqual(dialogs, [])
  } finally { await fixture.cleanup() }
})

test('Leaving Models with an unsaved draft says so once per draft, and can save or return', { timeout: 120_000 }, async () => {
  const fixture = await createHostFixture('models-draft-notice')
  try {
    await fixture.start()
    await fixture.save(models)
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    await page.setViewport({ width: 1440, height: 850 })
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const hidden = selector => page.waitForSelector(selector, { hidden: true })
    const click = async selector => { await visible(selector); await page.click(selector) }
    const notice = '[data-models-draft-notice]'
    const add = '[data-add-provider-dialog]'
    const ask = '[data-confirm-dialog]'
    const chat = async () => {
      await page.evaluate(() => window.foxwarmTest.switchToSession('main'))
      await page.waitForFunction(() => decodeURIComponent(location.hash).endsWith('main'))
    }
    const manage = () => shownModels(page, async () => { await click('[data-sidebar-nav="management"]'); await chooseManagementSection(page, 'models') })
    const stays = async () => { await sleep(600); assert.equal(await page.$(notice), null) }
    const addModel = async id => {
      await click('[data-provider-add-models="local"]:enabled')
      await visible(add)
      // The listing that opens with the dialog changes it; act once that is over.
      await page.waitForSelector('[data-add-list-status]:not([data-add-list-status="loading"])')
      await page.type('[data-add-model-filter]', id)
      await click('[data-add-custom-model]')
      await click('[data-add-confirm]:enabled')
      await hidden(add)
    }
    await manage()

    // Nothing entered: the Add provider dialog just closes.
    await click('[data-add-provider-btn]'); await visible(add)
    await page.keyboard.press('Escape'); await hidden(add)
    assert.equal(await page.$(ask), null)

    // A pasted address is asked about, however the dialog is closed.
    await click('[data-add-provider-btn]')
    await page.type('[data-add-provider-search]', 'http://127.0.0.1:9/v1')
    await page.keyboard.press('Enter')
    for (const close of [
      () => page.keyboard.press('Escape'),
      () => page.click(`${add} button[aria-label="Cancel"]`),
      () => page.mouse.click(5, 5),
    ]) {
      await close(); await visible(ask)
      await click('[data-confirm-dialog-cancel]'); await hidden(ask)
      assert.ok(await page.$(add))
    }
    await page.keyboard.press('Escape'); await visible(ask)
    await click('[data-confirm-dialog-confirm]'); await hidden(add)

    // Leaving with an added but unsaved model says so; returning removes the notice.
    await addModel('draft-one')
    await stays()
    await chat(); await visible(notice)
    assert.match(await page.$eval(notice, node => node.textContent), /aren't saved yet/)
    await assertBelowHeaders(page)
    await click('[data-models-draft-notice-back]')
    await visible('[data-provider-add-models="local"]'); await hidden(notice)
    await chat(); await stays()

    // A changed draft is announced again, also from another Management page.
    await manage(); await addModel('draft-two')
    await chooseManagementSection(page, 'appearance'); await visible(notice)
    await click(`${notice} [data-notice-close]`); await hidden(notice)
    await chat(); await stays()

    // A failed save brings the user back to the error and keeps the draft.
    await manage(); await addModel('draft-three')
    let reject = true
    await page.setRequestInterception(true)
    page.on('request', request => {
      if (reject && request.url().endsWith('/api/setup/models') && request.method() === 'POST') {
        void request.respond({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'synthetic save failure' }) })
      } else void request.continue()
    })
    await chat(); await click('[data-models-draft-notice-save]')
    await visible(`${bar} [role="alert"]`); await hidden(notice)
    assert.match(await page.$eval(bar, node => node.textContent), /synthetic save failure/)
    await chat(); await stays()
    assert.doesNotMatch(await readFile(fixture.modelPath, 'utf8'), /draft-three/)

    // Saving from the notice writes the file and the Session can pick the model.
    reject = false
    await manage(); await addModel('draft-four')
    await chat(); await click('[data-models-draft-notice-save]')
    await hidden(notice)
    await until(async () => (await readFile(fixture.modelPath, 'utf8')).includes('draft-four'), 'saved from the notice')
    await click('.foxwarm-model-selector-trigger')
    await page.waitForFunction(() => document.querySelector('[data-model-selector-popup]')?.textContent.includes('draft-four'))
    await page.keyboard.press('Escape')

    // Beside another page Models stays visible, so there is nothing to say.
    await manage(); await addModel('draft-five')
    await click('[data-management-open-beside]'); await visible(`${detached} ${dirty}`)
    await chooseManagementSection(page, 'appearance')
    await stays()

    // In a split without Models, the notice still clears both panes' tabs and headers.
    await click('[data-management-move-back]'); await hidden(detached)
    // Open beside leaves the previous page in the center, so visit a page other than Models first.
    await chooseManagementSection(page, 'overview'); await visible(notice)
    await chooseManagementSection(page, 'appearance')
    await click('[data-management-open-beside]'); await visible(detached); await visible(notice)
    assert.equal(await page.$$eval('[data-pane-id]', panes => panes.length), 2)
    await assertBelowHeaders(page)

    // On a phone the notice covers nothing that can be tapped, on the list or a Management page.
    await page.setViewport({ width: 390, height: 844 })
    await page.evaluate(() => { location.hash = '' })
    await visible('#mobile-tab-sessions'); await visible(notice)
    await page.waitForSelector('[data-session-id="main"]')
    await assertNothingUnderNotices(page)
    await click('#mobile-tab-manage'); await visible(notice)
    await assertNothingUnderNotices(page)
  } finally { await fixture.cleanup() }
})

test('A save from the notice is dropped with its draft, and an input method Escape keeps the dialog', { timeout: 120_000 }, async () => {
  const fixture = await createHostFixture('models-draft-discard')
  try {
    await fixture.start()
    await fixture.save(models)
    await fixture.api('POST', '/api/webui/settings', { mode: 'full' })
    const page = await fixture.openApp()
    page.setDefaultTimeout(9000)
    await page.setViewport({ width: 1440, height: 850 })
    const visible = selector => page.waitForSelector(selector, { visible: true })
    const hidden = selector => page.waitForSelector(selector, { hidden: true })
    const click = async selector => { await visible(selector); await page.click(selector) }
    const add = '[data-add-provider-dialog]'
    const saveNotice = '[data-models-draft-notice-save]'
    let held = null, writes = 0
    await page.setRequestInterception(true)
    page.on('request', request => {
      const url = request.url()
      if (url.endsWith('/api/setup/models/default-impact') && held === null) held = request
      else {
        if (url.endsWith('/api/setup/models') && request.method() === 'POST') writes += 1
        void request.continue()
      }
    })
    page.on('dialog', dialog => { void dialog.accept() })
    const addModel = async id => {
      await click('[data-provider-add-models="local"]:enabled')
      // The listing that opens with the dialog changes it; act once that is over.
      await page.waitForSelector('[data-add-list-status]:not([data-add-list-status="loading"])')
      await page.type('[data-add-model-filter]', id)
      await click('[data-add-custom-model]')
      await click('[data-add-confirm]:enabled')
      await hidden(add)
    }
    // The check answers only after the draft is gone; nothing is written afterwards.
    const release = async () => {
      const response = page.waitForResponse(value => value.url().endsWith('/api/setup/models/default-impact'))
      await held.continue()
      await response
      await sleep(800)
      held = null
      assert.equal(writes, 0)
      assert.doesNotMatch(await readFile(fixture.modelPath, 'utf8'), /discarded/)
    }

    // An input method's Escape cancels its candidates, and a handled one is not the dialog's.
    await click('[data-sidebar-nav="management"]'); await chooseManagementSection(page, 'models')
    await click('[data-add-provider-btn]'); await visible(add)
    for (const init of [{ isComposing: true }, { keyCode: 229 }, { handled: true }]) {
      await page.evaluate(({ handled, ...init }) => {
        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
        if (handled) event.preventDefault()
        document.querySelector('[data-add-provider-search]').dispatchEvent(event)
      }, init)
      await sleep(200)
      assert.ok(await page.$(add), JSON.stringify(init))
    }
    await page.keyboard.press('Escape'); await hidden(add)

    // Closing the Models tab while another settings tab keeps the settings alive.
    await chooseManagementSection(page, 'appearance')
    // Open beside may leave Models in the center, so the check can start with either step.
    await shownModels(page, async () => {
      await click('[data-management-open-beside]'); await visible(`${detached} [data-setup-section="appearance"]`)
      await chooseManagementSection(page, 'models')
    })
    await addModel('discarded-tab')
    await chooseManagementSection(page, 'overview')
    await click(saveNotice); await until(() => held, 'impact check started')
    await click(close('system:agents')); await hidden(center)
    assert.ok(await page.$('[data-setup-section="appearance"]'))
    await release()

    // Closing simple mode's Settings.
    await click('[data-global-ui-settings-split] button[aria-haspopup="dialog"]')
    await click('[data-switch-simple-mode]')
    await click('[data-simple-account-card]')
    await shownModels(page, () => click('[data-simple-menu-model]'))
    await addModel('discarded-simple')
    await chooseManagementSection(page, 'appearance')
    await click(saveNotice); await until(() => held, 'impact check started')
    await click('[data-simple-setup-close]'); await hidden('[data-simple-setup]')
    await release()
  } finally { await fixture.cleanup() }
})
