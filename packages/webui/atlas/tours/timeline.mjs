// J15 tool activity at three levels of detail, J17 a ToolScript run and J14 a patch, all from
// the gallery Sessions the demo generator recorded.
import { shot } from '../../test/screenshots.mjs'
import { openSession, settle } from '../tour-host.mjs'

const VIEWS = {
  conversation: 'Conversation view: the dialogue, with each turn\'s work folded into one activity line',
  grouped: 'Grouped view: tool calls grouped between the messages',
  detailed: 'Detailed view: every tool call, reasoning and commentary in order',
}

// Scrolls the chat so the first element containing `text` sits near the top.
async function scrollToText(page, text, selector = '.foxwarm-chat-messages *') {
  const found = await page.evaluate((text, selector) => {
    const element = [...document.querySelectorAll(selector)].find(node => node.childElementCount === 0 && node.textContent?.includes(text))
    element?.scrollIntoView({ block: 'start' })
    return !!element
  }, text, selector)
  await settle(page, 900)
  return found
}

export default async function timeline(t) {
  const { step } = t
  for (const [view, caption] of Object.entries(VIEWS)) {
    for (const locale of view === 'detailed' ? ['en', 'zh-CN'] : ['en']) {
      const page = await t.open({ locale, storage: { foxwarm_timeline_view_v1: view } })
      await step(`${view} ${locale}`, async () => {
        await openSession(page, 'gallery/files', 2500)
        await scrollToText(page, 'Walk through the file and command tools')
        await shot(page, { journey: 'J15', step: `${view}-view`, caption: `${caption} (the same Session in each view)` })
      })
    }
  }

  const page = await t.open({ locale: 'en', storage: { foxwarm_timeline_view_v1: 'detailed' } })
  await step('tool-card', async () => {
    await openSession(page, 'gallery/files', 2500)
    await scrollToText(page, 'Run the full test matrix')
    const card = await page.evaluateHandle(() => [...document.querySelectorAll('.foxwarm-tool-card')].find(card => card.textContent.includes('Run the test suite')) || null)
    if (!card.asElement()) throw new Error('tool card not found')
    await card.asElement().click()
    await settle(page, 900)
    await card.asElement().evaluate(node => node.scrollIntoView({ block: 'start' }))
    await settle(page, 600)
    await shot(page, { journey: 'J15', step: 'tool-card', caption: 'An expanded exec card: command, output, exit code and duration' })
  })
  await step('patch', async () => {
    await scrollToText(page, 'Clamp plan changes outside the billing period')
    await shot(page, { journey: 'J14', step: 'patch', caption: 'File changes shown as diffs in the edit and patch cards' })
  })
  await step('background-finished', async () => {
    await scrollToText(page, 'The background run finished')
    await shot(page, { journey: 'J05', step: 'running-command', caption: 'A background command finished and woke the Agent, which sent files with its reply' })
  })
  await step('toolscript', async () => {
    await openSession(page, 'gallery/automation', 2500)
    await scrollToText(page, 'Collect test and changelog facts')
    await shot(page, { journey: 'J17', step: 'toolscript', caption: 'A skill, a tool search, a timer and a ToolScript run in one turn' })
  })
  await step('errors', async () => {
    await openSession(page, 'gallery/errors', 2500)
    await shot(page, { journey: 'J15', step: 'errors', caption: 'Failed tool calls, a failed model request and a stopped turn' })
    await scrollToText(page, 'Try a few things that fail')
    await shot(page, { journey: 'J15', step: 'errors', caption: 'Tool errors are shown on the call that failed' })
  })
}
