// J01 first run on a separate, unconfigured Main: sign in, connect the first model, choose
// the mode and land in the first conversation. Desktop in English, phone in Chinese.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { demoToken, startMain, stopMain } from '../../demo/scripts/main-host.mjs'
import { shot } from '../../test/screenshots.mjs'
import { openPage, settle } from '../tour-host.mjs'

const MODELS = url => JSON.stringify({ default: 'tidepool-ai/demo-model', providers: { 'tidepool-ai': { providerType: 'openai-responses', baseUrl: url, apiKey: 'demo-provider-key', contextWindow: 200000, models: ['demo-model'] } } }, null, 2)

async function saveModels(page, url) {
  await page.waitForSelector('[data-models-view="yaml"]')
  await page.click('[data-models-view="yaml"]')
  const editor = '[aria-label="Models YAML editor"] [role="textbox"]'
  await page.waitForSelector(editor, { visible: true })
  await page.focus(editor)
  await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control')
  await page.keyboard.sendCharacter(MODELS(url))
  await settle(page, 500)
  await page.evaluate(() => [...document.querySelectorAll('button')].find(button => /^(Save models|Save and continue|保存模型|保存并继续)$/.test(button.textContent?.trim() || ''))?.click())
}

export default async function firstRun(t) {
  const { step, browser, tidepool } = t
  for (const [locale, device] of [['en', 'desktop'], ['zh-CN', 'phone']]) {
    const root = await mkdtemp(join(process.env.FOXWARM_TEST_TEMP_ROOT || tmpdir(), 'fw-atlas-first-'))
    const host = await startMain({ dataRoot: root, providerUrl: tidepool.modelUrl || 'http://127.0.0.1:9/v1', models: false })
    t.closeOnExit(async () => { await stopMain(host); await rm(root, { recursive: true, force: true }) })
    const installation = { baseUrl: host.baseUrl, token: demoToken }
    try {
      const page = await openPage(browser, installation, { locale, device, signedIn: false })
      await step(`sign-in ${locale}`, async () => {
        await page.waitForSelector('#token', { timeout: 15000 })
        await settle(page, 800)
        await shot(page, { journey: 'J01', step: 'sign-in', caption: 'Signing in with the access token printed when Foxwarm started' })
        await page.type('#token', demoToken)
        await page.keyboard.press('Enter')
        await page.waitForSelector('[data-first-run-surface]', { timeout: 20000 })
        await settle(page, 1500)
      })
      await step(`connect-model ${locale}`, async () => {
        await shot(page, { journey: 'J01', step: 'connect-model', caption: 'A new installation asks for a model first: pick a service' })
      })
      await step(`provider-form ${locale}`, async () => {
        const tile = await page.$('[data-first-run-add-flow] [data-service-tile="custom"]') || await page.$('[data-first-run-add-flow] [data-service-tile]')
        if (!tile) throw new Error('no service tile')
        await tile.click()
        await settle(page, 1000)
        await shot(page, { journey: 'J01', step: 'provider-form', caption: 'The connection form for the chosen service' })
      })
      await step(`mode-choice ${locale}`, async () => {
        await page.goto(`${installation.baseUrl}/`, { waitUntil: 'networkidle2' })
        await page.waitForSelector('[data-first-run-surface]', { timeout: 20000 })
        await saveModels(page, tidepool.modelUrl || 'http://127.0.0.1:9/v1')
        await page.waitForSelector('[data-mode-choice]', { timeout: 20000 })
        await settle(page, 1000)
        await shot(page, { journey: 'J01', step: 'mode-choice', caption: 'After the first model: choose simple or full mode' })
      })
      await step(`welcome ${locale}`, async () => {
        await page.click(device === 'phone' ? '[data-mode-option="simple"]' : '[data-mode-option="full"]')
        await page.click('[data-mode-choice-continue]')
        await page.waitForSelector('.foxwarm-chat-root', { timeout: 20000 })
        await settle(page, 2500)
        await shot(page, { journey: 'J01', step: 'welcome', caption: device === 'phone' ? 'The first topic in simple mode, with a welcome' : 'The first conversation in full mode, with a welcome' })
      })
    } finally {
      await stopMain(host)
      await rm(root, { recursive: true, force: true })
    }
  }
}
