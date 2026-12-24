// J11 the main paths on a 390 × 844 phone, in English and Chinese.
import { shot } from '../../test/screenshots.mjs'
import { openSession, settle } from '../tour-host.mjs'

export default async function mobile(t) {
  const { step } = t
  for (const locale of ['en', 'zh-CN']) {
    // The phone list defaults to Flat (most recent first); the tree shows Agents and children.
    const page = await t.open({ locale, device: 'phone', storage: { foxwarm_session_list_mobile_view_mode_v1: 'default' } })
    const zh = locale !== 'en'
    await step(`session-list ${locale}`, () => shot(page, { journey: 'J11', step: 'session-list', caption: 'Sessions on a phone, with search, display options and New session' }))
    await step(`chat ${locale}`, async () => {
      await openSession(page, 'tidepool/release', 2500)
      await shot(page, { journey: 'J11', step: 'chat', caption: 'A conversation on a phone' })
    })
    await step(`composer ${locale}`, async () => {
      await page.tap('.foxwarm-chat-root [contenteditable="true"]')
      await page.keyboard.type(zh ? '把发布说明再精简一点' : 'Make the release notes shorter')
      await settle(page, 600)
      await shot(page, { journey: 'J11', step: 'composer', caption: 'Writing on a phone: model, Node and attachments stay one tap away' })
    })
    await step(`manage-home ${locale}`, async () => {
      const fresh = await t.open({ locale, device: 'phone' })
      const manage = (await fresh.evaluateHandle(() => [...document.querySelectorAll('nav button, [role=tablist] button, button')].find(node => /^(Manage|管理)$/.test(node.textContent?.trim() || '')) || null)).asElement()
      if (!manage) throw new Error('Manage tab not found')
      await manage.tap()
      await settle(fresh, 1500)
      await shot(fresh, { journey: 'J11', step: 'manage-home', caption: 'Manage on a phone: every section on one page' })
      if (zh) return
      const models = (await fresh.evaluateHandle(() => [...document.querySelectorAll('button, a')].find(node => node.textContent?.trim().startsWith('Models')) || null)).asElement()
      if (models) {
        await models.tap()
        await settle(fresh, 1500)
        await shot(fresh, { journey: 'J11', step: 'manage-home', caption: 'A Management section on a phone' })
      }
    })
  }
}
