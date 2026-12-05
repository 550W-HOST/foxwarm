// A string alias through the original App over an owned Main: the picker names it by its key with
// its target as secondary detail, and its effort label is the target's default, like the target's.
import assert from 'node:assert/strict'
import { createHostFixture } from './mainHostFixture.mjs'
import { writeModelFixture } from './mainModelFixture.mjs'

const fixture = await createHostFixture('model-alias'), route = id => '/api/sessions/' + encodeURIComponent(id)
await writeModelFixture(fixture.data, { default: 'opus', providers: {
  solo: { providerType: 'openai-responses', baseUrl: 'http://127.0.0.1:1', effort: { allowed: ['low', 'high'], default: 'high' }, models: [{ id: 'wire', contextLimit: 10000 }] },
  opus: 'solo/wire',
} })

async function trigger(page, id) {
  await page.evaluate(id => window.foxwarmTest.switchToSession(id), id)
  const root = `[data-workbench-content-tab=${JSON.stringify('chat:' + id)}]`
  await page.waitForSelector(`${root} .foxwarm-model-selector-trigger`, { visible: true })
  await page.waitForFunction(root => document.querySelector(`${root} [data-model-trigger-name="true"]`)?.textContent?.trim(), {}, root)
  return page.$eval(`${root} .foxwarm-model-selector-trigger`, button => ({
    name: button.querySelector('[data-model-trigger-name="true"]').textContent.trim(),
    effort: button.querySelector('[data-model-trigger-effort="true"]').textContent.trim(),
  }))
}

try {
  await fixture.start()
  const models = (await fixture.api('GET', '/api/models')).body
  assert.equal(models.defaultKey, 'opus')
  const alias = models.models.find(option => option.key === 'opus')
  assert.equal(alias.providerType, 'alias'); assert.equal(alias.isVirtual, false)
  assert.deepEqual(alias.targets, ['solo/wire']); assert.equal(alias.defaultEffort, 'high')

  for (const [id, model] of [['alias', 'opus'], ['target', 'solo/wire']]) {
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: id })).status, 200)
    assert.equal((await fixture.api('POST', route(id) + '/model', { model })).status, 200)
    const session = (await fixture.api('GET', route(id) + '/state')).body.session
    assert.equal(session.modelKey, model); assert.equal(session.effectiveEffort, 'high')
  }

  const page = await fixture.openApp()
  await page.setViewport({ width: 1200, height: 800 })
  await page.evaluate(() => location.hash = 'chat'); await page.waitForSelector('.foxwarm-chat-root')
  const target = await trigger(page, 'target')
  const shown = await trigger(page, 'alias')
  assert.equal(shown.name, 'opus')
  assert.equal(target.name, 'wire')
  assert.equal(shown.effort, target.effort)
  assert.match(shown.effort, /high/i)

  await page.click('[data-workbench-content-tab="chat:alias"] .foxwarm-model-selector-trigger')
  const option = '[data-model-column="current"] [data-model-option-key="opus"]'
  await page.waitForSelector(option)
  assert.equal(await page.$eval(`${option} [data-model-option-target="true"]`, node => node.textContent.trim()), 'solo/wire')
  assert.equal(await page.$eval(option, node => node.getAttribute('data-model-option-selected')), 'true')
  await fixture.stop()
  console.log(JSON.stringify({ ok: true, alias: shown, target }))
} catch (error) {
  await fixture.retainDiagnostics()
  console.error(fixture.output)
  throw error
} finally {
  await fixture.cleanup()
}
