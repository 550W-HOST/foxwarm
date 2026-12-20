// J12 simple and full mode: one topic with a background helper, the sidebar with its account
// menu and the switch back to the workbench. The mode is an installation setting, so this tour restores
// full mode before it returns.
import { call, text } from '../../demo/scripts/scripted-model.mjs'
import { shot } from '../../test/screenshots.mjs'
import { settle, sleep } from '../tour-host.mjs'

export const turns = () => [
  {
    match: 'Help me plan the Tidepool 0.5.0 launch',
    steps: [
      { items: [call('atlas-s-1', 'create_child_session', { suffix: 'email', displayName: 'Customer email for annual plans', message: 'Draft the customer email for annual plans about the 0.5.0 proration change.' })] },
      { items: [text('Here is the launch plan:\n\n1. **Tuesday** – deploy 0.5.0 to staging and run the invoice checks.\n2. **Wednesday** – publish the announcement and the upgrade guide.\n3. **Thursday** – production deploy in the 14:00–16:00 UTC window.\n\nI asked a helper to draft the email to annual customers; you can follow it below.')] },
    ],
  },
  {
    match: 'Draft the customer email for annual plans',
    steps: [{ hold: 'Subject: Fairer credits when you change plans\n\nHi {first_name},\n\nStarting with our next release' }],
  },
]

async function setMode(api, mode) {
  await api('POST', '/webui/settings', { mode })
}

export default async function simple(t) {
  const { tidepool, step } = t
  try {
    await setMode(tidepool.api, 'simple')
    const topic = await tidepool.createSession({ agentId: 'main', sessionId: 'launch', displayName: 'Plan the 0.5.0 launch', cwd: t.workspace })
    await tidepool.send(topic, 'Help me plan the Tidepool 0.5.0 launch.')
    await tidepool.waitIdle(topic)
    await tidepool.waitFor(async () => (await tidepool.state(`${topic}_email`)).busy, 'helper running', 20000).catch(() => {})
    for (const [locale, device] of [['en', 'desktop'], ['zh-CN', 'desktop'], ['en', 'phone']]) {
      const page = await t.open({ locale, device, storage: { foxwarm_simple_topic_v1: topic } })
      await page.waitForSelector('[data-simple-app]', { timeout: 20000 })
      await settle(page, 1500)
      await step(`simple-home ${locale} ${device}`, () => shot(page, { journey: 'J12', step: 'simple-home', caption: 'Simple mode: the conversation beside a sidebar of topics, background work and reminders' }))
      await step(`progress ${locale} ${device}`, async () => {
        const card = await page.$('[data-simple-progress-card], [data-progress-card]')
        if (!card) throw new Error('no progress card')
        await card.scrollIntoView()
        await settle(page, 400)
        await shot(page, { journey: 'J12', step: 'progress-cards', caption: 'A helper working in the background shows as a progress card' })
        if (device === 'desktop' && locale === 'en') {
          await card.click()
          await settle(page, 1200)
          await shot(page, { journey: 'J12', step: 'progress-cards', caption: 'Opening a card shows the helper\'s conversation, read-only' })
          await page.keyboard.press('Escape')
          await settle(page, 400)
        }
      })
      if (device === 'phone') {
        await step(`drawer ${locale}`, async () => {
          await page.click('[data-simple-drawer-open]')
          await page.waitForSelector('[data-simple-drawer] [data-simple-topics]')
          await settle(page, 500)
          await shot(page, { journey: 'J12', step: 'topics', caption: 'On a phone the sidebar is a drawer from the left' })
        })
        continue
      }
      await step(`menu ${locale}`, async () => {
        await page.click('[data-simple-account-card]')
        await page.waitForSelector('[data-simple-menu]')
        await settle(page, 500)
        await shot(page, { journey: 'J12', step: 'topics', caption: 'The account card opens the menu: model, chat apps, appearance, language and full mode' })
        await page.keyboard.press('Escape')
      })
    }
    await step('switch-to-full', async () => {
      const page = await t.open({ locale: 'en', storage: { foxwarm_simple_topic_v1: topic } })
      await page.waitForSelector('[data-simple-app]', { timeout: 20000 })
      await page.click('[data-simple-account-card]')
      await page.waitForSelector('[data-simple-menu]')
      await page.click('[data-simple-menu-full]')
      await page.waitForFunction(() => !document.querySelector('[data-simple-app]'), { timeout: 15000 })
      await settle(page, 1500)
      await shot(page, { journey: 'J12', step: 'switch-mode', caption: 'Full mode opens the same conversation in the workbench' })
    })
  } finally {
    await setMode(tidepool.api, 'full').catch(() => {})
    await sleep(300)
  }
}
