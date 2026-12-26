// J08 Agents and skills and J07 memory, in Management › Agents.
import { shot } from '../../test/screenshots.mjs'
import { goHash, settle } from '../tour-host.mjs'

async function openTab(page, tab) {
  await page.click(`[data-agent-tab="${tab}"]`)
  await settle(page, 1000)
}

export default async function agents(t) {
  const { step } = t
  for (const locale of ['en', 'zh-CN']) {
    const page = await t.open({ locale })
    const zh = locale !== 'en'
    await step(`agents-section ${locale}`, async () => {
      await goHash(page, 'tab/manage:agents', 1800)
      await page.click('[data-architecture-agent-id="tidepool"]')
      await settle(page, 1000)
      await shot(page, { journey: 'J08', step: 'agents-section', caption: 'Agents: each with its own memory and Sessions; the selected Agent\'s overview on the right' })
    })
    await step(`memory-files ${locale}`, async () => {
      await openTab(page, 'prompt')
      await shot(page, { journey: 'J07', step: 'memory-files', caption: 'What the Agent reads every turn: the framework prompt, installation additions and its own memory files' })
    })
    await step(`skills ${locale}`, async () => {
      await openTab(page, 'skills')
      await shot(page, { journey: 'J08', step: 'skills', caption: 'Skills available to the Agent: its own, shared and built in' })
    })
    if (zh) continue
    await step('rules', async () => {
      await openTab(page, 'rules')
      await shot(page, { journey: 'J08', step: 'permissions', caption: 'An Agent\'s rules: installation rules first, then its own layer' })
    })
    await step('settings', async () => {
      await openTab(page, 'settings')
      await shot(page, { journey: 'J08', step: 'agent-detail', caption: 'Agent settings: name, memory, skills, permissions, default Node and working directory' })
    })
    await step('edit-memory', async () => {
      await openTab(page, 'prompt')
      const file = await page.$('[data-prompt-file="MEMORY.md"]')
      if (!file) throw new Error('MEMORY.md entry not found')
      await file.click()
      await settle(page, 2500)
      await shot(page, { journey: 'J07', step: 'edit-memory', caption: 'Opening a memory file to read or edit it' })
    })
  }
}
