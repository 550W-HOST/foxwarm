// J16 the Workbench: tabs, split panes, pane actions and the Session panel.
import { shot } from '../../test/screenshots.mjs'
import { goHash, openSession, settle } from '../tour-host.mjs'

export default async function workbench(t) {
  const { step } = t
  const page = await t.open({ locale: 'en' })
  await step('tabs', async () => {
    // Double-clicking a Session row keeps its tab instead of reusing the preview tab.
    for (const id of ['tidepool/release', 'tidepool/proration-v2', 'tidepool/support']) {
      const row = await page.$(`[data-session-id="${id}"]`)
      await row.click({ clickCount: 2 })
      await settle(page, 1200)
    }
    await shot(page, { journey: 'J16', step: 'tabs', caption: 'Kept Sessions open as tabs; a single click previews in the reusable tab' })
  })
  await step('pane-menu', async () => {
    const tab = await page.$('[data-workbench-tab-handle]') || await page.$('[data-tab-id^="chat:"]')
    if (!tab) throw new Error('no tab to open the menu of')
    await tab.click({ button: 'right' })
    await settle(page, 700)
    await shot(page, { journey: 'J16', step: 'pane-menu', caption: 'Tab and pane actions: keep, move, split, close and open in a new window' })
    await page.keyboard.press('Escape')
    await settle(page, 300)
  })
  await step('split', async () => {
    await goHash(page, 'tab/manage:overview', 2000)
    const beside = await page.$('[data-management-open-beside]')
    if (!beside) throw new Error('Open beside not found')
    await beside.click()
    await settle(page, 1500)
    await openSession(page, 'gallery/live', 2000)
    await shot(page, { journey: 'J16', step: 'split', caption: 'Split panes: the live Overview beside a running Session' })
  })
  await step('session-panel', async () => {
    const fresh = await t.open({ locale: 'en' })
    await openSession(fresh, 'gallery/delegation', 2000)
    await fresh.click('[data-session-panel-toggle]')
    await settle(fresh, 1500)
    await shot(fresh, { journey: 'J16', step: 'session-panel', caption: 'The Session panel in its Chat tab: child Sessions, Tasks and files beside the conversation' })
  })
}
