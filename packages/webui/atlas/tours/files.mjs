// J14 files, Code and Terminal, and J13 choosing a Session's Node.
import { shot } from '../../test/screenshots.mjs'
import { openSession, settle, sleep } from '../tour-host.mjs'

export default async function files(t) {
  const { step } = t
  const page = await t.open({ locale: 'en' })
  await openSession(page, 'gallery/files', 2500)

  await step('file-link', async () => {
    const link = await page.evaluateHandle(() => [...document.querySelectorAll('.foxwarm-chat-messages a, .foxwarm-chat-messages button, .foxwarm-chat-messages [role=button]')].reverse().find(node => /proration\.js|NOTES\.md|plans\.csv/.test(node.textContent || '')) || null)
    if (!link.asElement()) throw new Error('no file link in the reply')
    await link.asElement().click()
    await settle(page, 1800)
    await shot(page, { journey: 'J14', step: 'file-link', caption: 'A file named in the conversation opens in a viewer beside it' })
    await page.keyboard.press('Escape')
    await settle(page, 400)
  })

  await step('session-node', async () => {
    await openSession(page, 'tidepool/release', 2000)
    const trigger = await page.$('.foxwarm-chat-root button[aria-label^="Execution node"]')
    if (!trigger) throw new Error('node selector not found')
    await trigger.click()
    await settle(page, 800)
    await shot(page, { journey: 'J13', step: 'session-node', caption: 'Choosing the Node where this Session\'s commands run' })
    await page.keyboard.press('Escape')
    await settle(page, 300)
  })

  await step('terminal', async () => {
    await page.click('[data-status-terminal-panel]')
    await settle(page, 1500)
    const add = await page.$('[data-terminal-new]')
    if (add) await add.click()
    await sleep(2500)
    await page.keyboard.type('git log --oneline -3 && ls\n')
    await settle(page, 1500)
    await shot(page, { journey: 'J14', step: 'terminal', caption: 'The terminal panel below the tabs, running on the Session\'s Node' })
    await page.click('[data-status-terminal-panel]')
    await settle(page, 500)
  })

  await step('code', async () => {
    const node = await page.$('[data-session-header-node][aria-haspopup="menu"]')
    if (!node) throw new Error('Session Node menu not found')
    await node.click()
    await settle(page, 500)
    const code = (await page.evaluateHandle(() => [...document.querySelectorAll('[role="menuitem"]')].find(node => /Code/.test(node.textContent || '')) || null)).asElement()
    if (!code) throw new Error('Code menu item not found')
    await code.click()
    await sleep(8000)
    await settle(page, 1500)
    await shot(page, { journey: 'J14', step: 'code', caption: 'Code opens the Session\'s working directory in an editor tab' })
  })
}
