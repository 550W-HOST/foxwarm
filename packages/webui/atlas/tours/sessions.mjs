// J04 session list and search.
import { shot } from '../../test/screenshots.mjs'
import { goHash, openSession, settle } from '../tour-host.mjs'

export default async function sessions(t) {
  const { step } = t
  for (const locale of ['en', 'zh-CN']) {
    const page = await t.open({ locale })
    const zh = locale !== 'en'
    await openSession(page, 'tidepool/release')
    await step(`list ${locale}`, async () => {
      // Child Sessions open under their parents.
      for (const toggle of await page.$$('button[aria-label="Expand child sessions"], button[aria-label="展开子会话"]')) await toggle.click().catch(() => {})
      await settle(page, 800)
      await shot(page, { journey: 'J04', step: 'list', caption: 'The Session list: questions waiting for you first, then Sessions with their Agent and state' })
      if (!zh) await shot(page, { journey: 'J04', step: 'children', caption: 'Child Sessions grouped under the Session that started them', element: '.foxwarm-sidebar-frame, .foxwarm-sidebar-panel', padding: 0 })
    })
    await step(`new-session ${locale}`, async () => {
      await page.click('button[aria-label="New session"], button[aria-label="新建会话"]')
      await settle(page, 800)
      await shot(page, { journey: 'J04', step: 'new-session', caption: 'Starting a new Session: choose the Agent, more options are folded away' })
      if (!zh) {
        const add = await page.$('[role="dialog"] button[aria-label="New agent"]')
        if (add) {
          await add.click()
          await settle(page, 900)
          await page.waitForSelector('[data-agent-template-chooser]', { visible: true, timeout: 10000 })
          await shot(page, { journey: 'J08', step: 'create-agent', caption: 'Creating an Agent starts from a purpose template: what it does, a sample, its permissions and first steps' })
          await page.click('[data-agent-template="project-lead"]')
          await settle(page, 500)
          await page.click('[data-agent-template-use]')
          await page.waitForSelector('[data-agent-template-name]', { visible: true, timeout: 10000 })
          await settle(page, 600)
          await shot(page, { journey: 'J08', step: 'agent-template-form', caption: 'A template\'s form asks only for the project; permissions are one line and the rest is under More settings' })
          await page.keyboard.press('Escape')
          await settle(page, 400)
          const discard = await page.$('[data-confirm-dialog-confirm]')
          if (discard) { await discard.click(); await settle(page, 400) }
        }
      }
      await page.keyboard.press('Escape')
      await settle(page, 300)
      await page.keyboard.press('Escape')
      await settle(page, 300)
    })
    await step(`row-menu ${locale}`, async () => {
      const row = await page.$('[data-session-id="tidepool/proration-v2"]')
      await row.click({ button: 'right' })
      await settle(page, 700)
      await shot(page, { journey: 'J04', step: 'row-menu', caption: 'A Session\'s menu: pin, rename, archive, fork, review, child Session and notifications' })
      await page.keyboard.press('Escape')
      await settle(page, 300)
    })
    await step(`list-modes ${locale}`, async () => {
      await page.click('[data-session-list-display-options]')
      await settle(page, 700)
      await shot(page, { journey: 'J04', step: 'list-modes', caption: 'Display options: order by default, time or flat, group by Agent or Node, row detail' })
      await page.keyboard.press('Escape')
      await settle(page, 300)
    })
    await step(`history-search ${locale}`, async () => {
      await page.click('[data-global-search-field]')
      await settle(page, 500)
      await page.keyboard.type('proration')
      await settle(page, 1500)
      await shot(page, { journey: 'J04', step: 'history-search', caption: 'Search (Ctrl+K) finds Sessions by name and ID; message search needs the vector service' })
      await page.keyboard.press('Escape')
      await settle(page, 300)
    })
    if (zh) continue
    await step('filter', async () => {
      await goHash(page, 'tab/manage:sessions', 2000)
      const search = await page.$('input[placeholder="Search sessions..."], input[aria-label="Search sessions"]')
      if (search) { await search.type('release'); await settle(page, 1000) }
      await shot(page, { journey: 'J04', step: 'filter', caption: 'Management › Sessions filters every Session by name, state, Agent and Node, with details beside' })
    })
  }
}
