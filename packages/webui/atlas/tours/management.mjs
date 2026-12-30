// The Management Center: J10 settings, J02 models, J06 channels, J08 permissions, J09 usage,
// J13 Nodes and J17 timers and webhooks.
import { call, text } from '../../demo/scripts/scripted-model.mjs'
import { shot } from '../../test/screenshots.mjs'
import { clickText, goHash, settle } from '../tour-host.mjs'

export const turns = () => [
  {
    match: 'Check the invoices every Monday morning',
    steps: [
      { items: [call('atlas-m-1', 'ctl', { command: "timer create --cron '0 8 * * 1' --message 'Run the weekly invoice check and post a one-line summary.'" })] },
      { items: [call('atlas-m-2', 'ctl', { command: "timer create --cron '30 17 * * 5' --message 'Summarize this week\\'s merged changes for the changelog.'" })] },
      { items: [text('Done. The invoice check runs every Monday at 08:00 and the changelog summary every Friday at 17:30.')] },
    ],
  },
]

const section = (page, id, ms = 1800) => goHash(page, `tab/manage:${id}`, ms)

export default async function management(t) {
  const { tidepool, step } = t
  await step('seed timers', async () => {
    const id = await tidepool.createSession({ agentId: 'tidepool', sessionId: 'schedules', displayName: 'Weekly checks', cwd: t.workspace })
    await tidepool.send(id, 'Check the invoices every Monday morning and summarize merged changes on Friday evenings.')
    await tidepool.waitIdle(id)
  })
  await step('seed secret', async () => {
    await tidepool.api('PUT', '/setup/secrets/stripe-test-key', { value: 'sk_test_example' })
    await tidepool.api('PUT', '/setup/secrets/stripe-test-key', { description: 'Stripe test mode key for the invoice checks' })
  })

  for (const locale of ['en', 'zh-CN']) {
    const page = await t.open({ locale })
    const zh = locale !== 'en'
    await step(`manage-home ${locale}`, async () => {
      await section(page, 'overview', 2500)
      await shot(page, { journey: 'J10', step: 'manage-home', caption: 'The Management Center: grouped sections on the left, the live Overview first' })
    })
    await step(`models ${locale}`, async () => {
      await section(page, 'models')
      await shot(page, { journey: 'J02', step: 'models-section', caption: 'Models: providers, their models with context and prices, and the default model' })
      if (zh) return
      await clickText(page, 'Add provider')
      await settle(page, 1200)
      await shot(page, { journey: 'J02', step: 'add-connection', caption: 'Adding a provider starts from a list of services' })
      const tile = await page.$('[data-service-tile]')
      if (tile) {
        await tile.click()
        await settle(page, 1000)
        await shot(page, { journey: 'J02', step: 'add-connection', caption: 'The connection form for the chosen service' })
      }
      await page.keyboard.press('Escape')
      await section(page, 'models')
      const defaults = await page.$('[data-models-default-model], #default-model')
      const box = await page.evaluate(() => [...document.querySelectorAll('h2, h3, div')].find(el => el.textContent?.trim() === 'Default model and aliases')?.getBoundingClientRect().top)
      if (box) await page.evaluate(top => document.querySelector('[data-models-scroll]')?.scrollBy(0, top - 140), box)
      await settle(page, 600)
      await shot(page, { journey: 'J02', step: 'default-model', caption: 'The default model for new conversations, the advisor model and aliases' })
      void defaults
    })
    await step(`channels ${locale}`, async () => {
      await section(page, 'channels')
      await shot(page, { journey: 'J06', step: 'channels-section', caption: 'Channels: each chat app connection with its status' })
      if (zh) return
      await page.click('[data-channel-add]')
      await settle(page, 1000)
      await shot(page, { journey: 'J06', step: 'add-channel', caption: 'Adding a channel: choose the chat app' })
      await page.keyboard.press('Escape')
    })
    await step(`usage ${locale}`, async () => {
      await section(page, 'usage', 2500)
      await shot(page, { journey: 'J09', step: 'usage-section', caption: 'Usage this month: tokens, cache and requests by Agent' })
    })
    await step(`authorization ${locale}`, async () => {
      await section(page, 'authorization')
      await shot(page, { journey: 'J08', step: 'permissions', caption: 'Tool authorization: the installation-wide rules every Agent and client follows' })
    })
    await step(`nodes ${locale}`, async () => {
      await section(page, 'nodes')
      await shot(page, { journey: 'J13', step: 'nodes-section', caption: 'Nodes: where commands run, their status, Sessions and quick Code and Terminal launchers' })
      if (zh) return
      await page.click('[data-node-onboarding-open]')
      await settle(page, 1200)
      await shot(page, { journey: 'J13', step: 'add-node', caption: 'Adding a Node: pick the platform and follow the pairing steps' })
      await page.keyboard.press('Escape')
    })
    await step(`timers ${locale}`, async () => {
      await section(page, 'timers')
      const first = await page.$('[data-timer-row], [data-timer-id]')
      if (first) { await first.click(); await settle(page, 600) }
      await shot(page, { journey: 'J17', step: 'timers', caption: 'Timers created by Agents, with their schedule, next run and action' })
    })
    await step(`timer-examples ${locale}`, async () => {
      await section(page, 'timers')
      const trigger = await page.$('[data-system-timers-new]')
      if (!trigger) throw new Error('New timer button not found')
      await trigger.click()
      await settle(page, 700)
      await shot(page, { journey: 'J17', step: 'timer-examples', caption: 'New timer offers ready-made examples, each with its schedule' })
      await page.keyboard.press('Escape')
      await settle(page, 300)
    })
    await step(`webhooks ${locale}`, async () => {
      await section(page, 'webhooks')
      await shot(page, { journey: 'J17', step: 'webhooks', caption: 'Webhooks: events from outside services and the Session each one reaches' })
    })
    await step(`appearance ${locale}`, async () => {
      await section(page, 'appearance')
      await shot(page, { journey: 'J10', step: 'appearance', caption: 'Appearance: instance name and icon, language, and the theme used for light and dark' })
    })
    if (!zh) await step('manage-search', async () => {
      await section(page, 'overview')
      await page.click('[data-management-search]')
      await page.keyboard.type('theme')
      await settle(page, 800)
      await shot(page, { journey: 'J10', step: 'manage-search', caption: 'Searching the Management Center finds sections and individual settings' })
      await page.keyboard.press('Escape')
    })
    await step(`notifications ${locale}`, async () => {
      await section(page, 'notifications')
      await shot(page, { journey: 'J10', step: 'notifications', caption: 'Notifications for questions and finished work in this browser and with push' })
    })
    if (zh) continue
    await step('secrets', async () => {
      await section(page, 'secrets')
      await shot(page, { journey: 'J10', step: 'secrets', caption: 'Secrets: stored keys that settings refer to by name' })
    })
    await step('config', async () => {
      await section(page, 'config')
      await shot(page, { journey: 'J10', step: 'config', caption: 'The configuration file in an editor with validation' })
    })
  }
}
