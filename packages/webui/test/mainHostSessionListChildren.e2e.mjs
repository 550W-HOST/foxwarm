// Expanded Session list rows load children that appear later without showing an unloaded retry;
// manually collapsed rows stay collapsed, and a failed load offers Retry without repeating itself.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createHostFixture, sleep, until } from './mainHostFixture.mjs'

const LIST = '[data-session-list-scroll-container]'
const row = id => `${LIST} [data-session-id="${id}"]`
const loading = id => `${LIST} [data-session-branch-loading="${id}"]`
const retry = id => `${LIST} [data-session-branch-retry="${id}"]`

// Holds or fails `/api/session-list/children` requests for the named parents while the test says so.
function branchGate(page) {
  const gate = { mode: 'pass', parents: new Set(), held: [], requests: [] }
  page.on('request', request => {
    const url = new URL(request.url())
    if (!url.pathname.endsWith('/api/session-list/children')) return void request.continue()
    const parents = (JSON.parse(request.postData() || '{}').parents || []).map(parent => parent.parentSessionId)
    gate.requests.push(parents)
    if (!parents.some(id => gate.parents.has(id))) return void request.continue()
    if (gate.mode === 'hold') { gate.held.push(request); return }
    if (gate.mode === 'fail') { void request.respond({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic outage' }) }); return }
    void request.continue()
  })
  gate.release = async () => { gate.mode = 'pass'; for (const request of gate.held.splice(0)) await request.continue() }
  gate.countFor = id => gate.requests.filter(parents => parents.includes(id)).length
  return gate
}

async function start(name) {
  let gate
  const fixture = await createHostFixture(name, { onPage: page => { gate = branchGate(page); return page.setRequestInterception(true) } })
  await writeFile(fixture.modelPath, 'default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1\n    models: [wire]\n')
  await fixture.start()
  return { fixture, gate: () => gate }
}

async function createSession(fixture, id, parentSessionId) {
  const result = await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id, ...(parentSessionId ? { parentSessionId } : {}) })
  assert.ok(result.status < 300, `${id}: ${JSON.stringify(result)}`)
}

async function switchTo(page, id) {
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  await page.waitForSelector(`${row(id)}[data-session-current]`, { visible: true })
}

test('expanded branches load newly appearing children and failed loads wait for Retry', async () => {
  const { fixture, gate: currentGate } = await start('session-list-auto-children')
  try {
    await createSession(fixture, 'case-parent')
    await createSession(fixture, 'case-child', 'case-parent')
    await createSession(fixture, 'outer-parent')
    await createSession(fixture, 'open-parent', 'outer-parent')
    await createSession(fixture, 'fail-root')
    await createSession(fixture, 'fail-parent', 'fail-root')
    const page = await fixture.openApp(), gate = currentGate()
    await page.setViewport({ width: 1440, height: 900 })
    await page.waitForSelector(row('case-parent'), { visible: true })

    // Opened child first, back to its parent, then the child gets its first descendant.
    await switchTo(page, 'case-child')
    await page.waitForSelector(row('case-child'), { visible: true })
    await switchTo(page, 'case-parent')
    await page.waitForSelector(row('case-child'), { visible: true })
    gate.parents = new Set(['case-child']); gate.mode = 'hold'
    await createSession(fixture, 'case-grandchild', 'case-child')
    await until(() => gate.held.some(request => JSON.parse(request.postData() || '{}').parents?.some(parent => parent.parentSessionId === 'case-child')), 'the child branch is requested')
    await page.waitForSelector(loading('case-child'), { visible: true })
    assert.equal(await page.$(retry('case-child')), null, 'no retry appears while loading')
    await gate.release()
    await page.waitForSelector(row('case-grandchild'), { visible: true })
    assert.equal(await page.$(loading('case-child')), null)
    assert.equal(await page.$(retry('case-child')), null)

    // The current Session has no children, then gets its first child.
    await switchTo(page, 'open-parent')
    await page.waitForSelector(row('open-parent'), { visible: true })
    gate.parents = new Set(['open-parent']); gate.held = []; gate.mode = 'hold'
    await createSession(fixture, 'open-child', 'open-parent')
    await until(() => gate.held.some(request => JSON.parse(request.postData() || '{}').parents?.some(parent => parent.parentSessionId === 'open-parent')), 'the open branch is requested')
    await page.waitForSelector(loading('open-parent'), { visible: true })
    assert.equal(await page.$(retry('open-parent')), null, 'no retry appears while loading')
    await gate.release()
    await page.waitForSelector(row('open-child'), { visible: true })
    assert.equal(await page.$(retry('open-parent')), null)

    // A child that was never opened stays collapsed and asks for nothing when it gains a child.
    gate.parents = new Set(['open-child']); gate.held = []; gate.mode = 'hold'
    const neverOpened = gate.countFor('open-child')
    await createSession(fixture, 'never-child', 'open-child')
    await page.waitForSelector(`${row('open-child')} button[aria-expanded="false"]`, { visible: true })
    await createSession(fixture, 'never-grandchild', 'never-child')
    await sleep(500)
    assert.equal(gate.countFor('open-child'), neverOpened, 'a collapsed row is not requested automatically')
    assert.equal(await page.$(retry('open-child')), null)
    gate.mode = 'pass'
    await page.click(`${row('open-child')} button[aria-expanded="false"]`)
    await page.waitForSelector(row('never-child'), { visible: true })
    assert.equal(await page.$(row('never-grandchild')), null)
    assert.equal(gate.countFor('never-child'), 0)

    // A manually collapsed row stays collapsed and is not requested when it gains children.
    await page.waitForSelector(`${row('open-parent')} button[aria-expanded="true"]`, { visible: true })
    await page.click(`${row('open-parent')} button[aria-expanded="true"]`)
    await page.waitForSelector(row('open-child'), { hidden: true })
    gate.parents = new Set(['open-parent']); gate.held = []; gate.mode = 'hold'
    const collapsedRequests = gate.countFor('open-parent')
    await createSession(fixture, 'collapsed-child', 'open-parent')
    await sleep(500)
    assert.equal(await page.$eval(`${row('open-parent')} button[aria-expanded]`, button => button.getAttribute('aria-expanded')), 'false')
    assert.equal(await page.$(row('open-child')), null)
    assert.equal(gate.countFor('open-parent'), collapsedRequests, 'a manually collapsed row is not requested automatically')
    assert.equal(gate.held.some(request => JSON.parse(request.postData() || '{}').parents?.some(parent => parent.parentSessionId === 'open-parent')), false)
    await gate.release()

    // A failed load shows Retry alone; the auto-load effect does not retry it, and a normal refresh recovers it.
    await switchTo(page, 'fail-parent')
    await page.waitForSelector(row('fail-parent'), { visible: true })
    gate.parents = new Set(['fail-parent']); gate.held = []; gate.mode = 'fail'
    await createSession(fixture, 'fail-child', 'fail-parent')
    await page.waitForSelector(retry('fail-parent'), { visible: true })
    assert.equal(await page.$(loading('fail-parent')), null)
    assert.equal(await page.$eval(retry('fail-parent'), button => button.textContent.trim()), 'Failed to load child sessions. Retry')
    await sleep(300)
    const failedRequests = gate.countFor('fail-parent')
    assert.ok(failedRequests >= 1)
    await sleep(500)
    assert.equal(await page.$(retry('fail-parent')).then(Boolean), true)
    assert.equal(gate.countFor('fail-parent'), failedRequests, 'the auto-load effect does not retry a failed branch')
    gate.mode = 'pass'
    await createSession(fixture, 'noise-one')
    await page.waitForSelector(row('fail-child'), { visible: true })
    assert.equal(await page.$(retry('fail-parent')), null)
    assert.ok(gate.countFor('fail-parent') > failedRequests, 'a normal refresh retries the failed branch')
  } catch (error) { await fixture.retainDiagnostics(); throw error } finally { await fixture.cleanup() }
})

test('a failed load more keeps the shown children and recovers on a normal refresh', async () => {
  const { fixture, gate: currentGate } = await start('session-list-more-failure')
  try {
    await createSession(fixture, 'more-parent')
    for (let index = 0; index < 8; index++) await createSession(fixture, `more-child-${index}`, 'more-parent')
    const page = await fixture.openApp(), gate = currentGate()
    await page.setViewport({ width: 1440, height: 900 })
    await page.waitForSelector(row('more-parent'), { visible: true })
    await switchTo(page, 'more-parent')
    await page.waitForSelector(`${LIST} [data-session-id^="more-child-"]`, { visible: true })
    const continuation = `${LIST} [data-session-continuation-owner="more-parent"]:enabled`
    await page.waitForSelector(continuation, { visible: true })
    const shown = () => page.$$eval(`${LIST} [data-session-id^="more-child-"]`, rows => rows.map(row => row.dataset.sessionId))
    const before = await shown()
    assert.ok(before.length > 0 && before.length < 8, `some children are shown with more available: ${before.length}`)

    gate.parents = new Set(['more-parent']); gate.mode = 'fail'
    await page.click(continuation)
    await page.waitForSelector(retry('more-parent'), { visible: true })
    assert.equal(await page.$eval(retry('more-parent'), button => button.textContent.trim()), 'Failed to load more child sessions. Retry')
    assert.deepEqual(await shown(), before, 'the shown children stay after a failed load more')

    gate.mode = 'pass'
    await createSession(fixture, 'noise-more')
    await page.waitForSelector(row('noise-more'), { visible: true })
    await page.waitForSelector(retry('more-parent'), { hidden: true })
    await until(async () => (await shown()).length === 8, 'all children are shown after the refresh')
  } catch (error) { await fixture.retainDiagnostics(); throw error } finally { await fixture.cleanup() }
})
