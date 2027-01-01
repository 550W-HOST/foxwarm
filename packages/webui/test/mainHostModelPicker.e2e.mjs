import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createHostFixture } from './mainHostFixture.mjs'
import { screenshotDir } from './screenshots.mjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

const current = '[data-model-column="current"]'
const child = '[data-model-column="child"]'
const trigger = '[data-chat-session-id="picker"] .foxwarm-model-selector-trigger'
const row = (key, scope = current) => `${scope} [data-model-option-key="${key}"]`
const shots = screenshotDir(import.meta.url)
const longModel = 'deepseek-ai/deepseek-v4-pro-with-a-very-long-release-and-variant-name'
const models = {
  default: 'router/google/gemini-3-flash',
  providers: {
    router: { service: 'openrouter', models: ['google/gemini-3-flash', 'anthropic/claude-opus-4', 'qwen/qwen3-coder'] },
    openai: { providerType: 'openai-responses', baseUrl: 'https://relay.example/v1', apiKey: 'fixture-key', models: [
      { id: 'writer', upstreamModelId: 'anthropic/claude-sonnet-4' }, 'gpt-5-mini', 'local-model', longModel,
    ] },
    direct: { providerType: 'openai-responses', baseUrl: 'https://api.openai.com/v1', models: ['gpt-5-mini'] },
    quick: 'openai/writer',
    fallback: { providerType: 'failover', targets: ['quick', 'direct'] },
  },
}

async function open(page) {
  await page.waitForSelector(trigger, { visible: true })
  await page.click(trigger)
  await page.waitForSelector(row('openai/writer'))
  await page.waitForSelector(`${current} input[type=search]:focus`)
}

async function shot(page, name) {
  if (!shots) return
  await page.mouse.move(2, 2)
  await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.transitionProperty).map(a => a.finished.catch(() => {}))))
  await page.screenshot({ path: join(shots, `${name}.png`), captureBeyondViewport: false })
}

test('Chat groups by connection and shows each model family across filters and child selections', async () => {
  const fixture = await createHostFixture('chat-model-picker')
  try {
    await writeFile(fixture.modelPath, JSON.stringify(models))
    await fixture.start()
    assert.equal((await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'picker' })).status, 200)
    const catalog = (await fixture.api('GET', '/api/models')).body
    const writer = catalog.models.find(model => model.key === 'openai/writer')
    assert.equal(writer.modelId, 'writer')
    assert.equal(writer.upstreamModelId, 'anthropic/claude-sonnet-4')
    assert.doesNotMatch(JSON.stringify(catalog), /relay\.example|fixture-key|baseUrl|apiKey/)
    const page = await fixture.openApp()
    await page.setViewport({ width: 1280, height: 820 })
    await page.evaluate(() => window.foxwarmTest.switchToSession('picker'))
    await open(page)
    const services = () => page.$$eval(`${current} [data-service-mark]`, marks => marks.map(mark => mark.dataset.serviceMark))
    const family = (key, scope) => page.$eval(row(key, scope), el => el.querySelector('[data-model-mark]')?.dataset.modelMark ?? null)
    assert.deepEqual(await services(), ['openrouter', 'generic', 'openai'])
    assert.equal(await family('router/google/gemini-3-flash'), 'gemini')
    assert.equal(await family('openai/writer'), 'claude')
    assert.equal(await family('openai/local-model'), 'generic')
    assert.equal(await family('quick'), 'claude')
    assert.equal(await family('fallback'), null)
    assert.equal(await page.$eval(`${row('fallback')} [data-model-option-target]`, el => el.title), 'failover: openai/writer, direct/gpt-5-mini')
    await shot(page, 'single-light')
    await page.keyboard.type('GPT-5')
    await page.keyboard.press('Enter')
    assert.deepEqual(await services(), ['generic', 'openai'])
    await page.keyboard.press('Escape')
    await page.waitForSelector(`${trigger}:focus`)
    await open(page)
    await page.keyboard.type('WrItEr')
    await page.keyboard.press('Enter')
    await page.waitForSelector(`${trigger} [title="openai/writer"]`)
    await open(page)
    await page.click('[data-model-child-mode="specific"]')
    await page.waitForSelector(`${child} input[type=search]:focus`)
    await page.waitForSelector(`${row('__default__', child)}[aria-pressed=true]`)
    assert.equal(await family('openai/writer', child), 'claude')
    await page.click(`${row('router/google/gemini-3-flash', child)} [data-model-mark]`)
    await page.waitForSelector(`${row('router/google/gemini-3-flash', child)}[aria-pressed=true]`)
    await page.waitForSelector(`${row('openai/writer')}[aria-pressed=true]`)
    await shot(page, 'desktop-light')
    await page.focus(`${child} input[type=search]`)
    await page.keyboard.type('quick')
    assert.equal(await family('quick', child), 'claude')
    await page.keyboard.press('Enter')
    await page.waitForSelector(`${trigger} [data-model-trigger-child][title*="quick"]`)
    await page.setViewport({ width: 344, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }])
    // The mobile viewport reloads the page. Don't wait for network idle here: the switch to the mobile
    // layout sends a request that the reload can cut off, and Chrome reports no end for it, so
    // Puppeteer would count it as in flight forever.
    await waitForWebUiReady(page)
    await page.waitForSelector('[data-mobile-chat-header] [data-model-trigger-name]')
    await page.waitForSelector(`${trigger}:not(:disabled)`, { visible: true })
    await page.tap(trigger)
    await page.waitForSelector(`[data-model-layout="compact"] ${row('quick', child)}[aria-pressed=true]`)
    assert.equal(await page.$$eval('[data-model-selector-scroll]', lists => lists.every(el => el.scrollWidth <= el.clientWidth)), true)
    assert.equal(await page.$eval(row(`openai/${longModel}`), el => {
      const label = el.querySelector('.truncate')
      return label.scrollWidth > label.clientWidth && getComputedStyle(label).textOverflow === 'ellipsis'
    }), true)
    await shot(page, 'narrow-dark')
    await page.tap(row('__default__', child))
    await page.waitForSelector('[data-model-columns="1"]')
    await page.tap(row('__default__'))
    // The phone's sheet closes with the choice.
    await page.waitForSelector('[data-model-selector-popup]', { hidden: true })
  } finally {
    await fixture.cleanup()
  }
})
