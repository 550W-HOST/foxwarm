// J03 conversation, J02 model picker and J09 turn usage, in a fresh Tidepool Session.
import { call, reasoning, text } from '../../demo/scripts/scripted-model.mjs'
import { shot } from '../../test/screenshots.mjs'
import { openSession, settle, sleep } from '../tour-host.mjs'

const SESSION = { agentId: 'tidepool', sessionId: 'announce', displayName: 'Announce 0.5.0' }
const ID = `${SESSION.agentId}/${SESSION.sessionId}`

const ANNOUNCEMENT = `Here is a draft for the 0.5.0 announcement:

## Tidepool 0.5.0: fairer plan changes

Changing plans in the middle of a billing period now credits **exactly** the unused time, down to the hour.

| Before | Now |
| --- | --- |
| Credit rounded to whole days | Credit for the exact unused time |
| Line totals rounded once, at the end | Every line, tax and total rounded to cents |

**Who notices:** customers on annual plans who switch mid-period will see slightly larger credits.

Want me to add an upgrade note for self-hosted installs?`

export const turns = () => [
  {
    match: 'Draft the 0.5.0 announcement',
    steps: [{ items: [reasoning('Lead with the customer-visible change, then a before/after table and who is affected.'), text(ANNOUNCEMENT)], reasoningTokens: 140, delayMs: 1500 }],
  },
  {
    match: 'Write the upgrade guide for annual plans',
    steps: [{ hold: '## Upgrading annual plans to 0.5.0\n\nAnnual plans keep their renewal date. When a customer changes plan mid-period:\n\n1. Tidepool computes the unused fraction of the current period' }],
  },
  {
    match: 'Also mention the new rounding of credits',
    steps: [{ items: [text('Noted: the guide will say that credits are rounded to cents when they are billed, not when they are computed.')] }],
  },
  {
    match: 'Which plan names should the announcement use',
    steps: [{ items: [call('atlas-q-1', 'ask_user', { questions: [
      { question: 'Which plan names should the announcement use?', options: [{ label: 'Starter, Team, Business', description: 'The names on the pricing page', recommended: true }, { label: 'Basic, Pro, Enterprise', description: 'The names in the billing API' }] },
    ] })] }],
  },
  {
    match: 'What does this chart show',
    steps: [{ items: [text('Revenue grew every month for all three plans. Business plans grew fastest, from about $8k to $14k a month, which is why the proration fix matters most there.')] }],
  },
]

export default async function conversation(t) {
  const { tidepool, step } = t
  await tidepool.createSession({ ...SESSION, cwd: t.workspace })
  const page = await t.open({ locale: 'en' })
  await openSession(page, ID)

  await step('compose', async () => {
    await page.click('.foxwarm-chat-root [contenteditable="true"]')
    await page.keyboard.type('Draft the 0.5.0 announcement for customers. Keep it short.')
    await settle(page, 400)
    await shot(page, { journey: 'J03', step: 'compose', caption: 'A new Session with a message ready to send' })
    await sendDraft(page)
    await tidepool.waitIdle(ID)
    await settle(page, 1200)
    await shot(page, { journey: 'J03', step: 'reply', caption: 'The finished reply: Markdown with a table, the activity line and its token count' })
  })
  await modelPicker(page, step)
  await turnUsage(page, step)

  await step('streaming', async () => {
    await tidepool.send(ID, 'Write the upgrade guide for annual plans.')
    await sleep(1500)
    await settle(page, 800)
    await shot(page, { journey: 'J03', step: 'streaming', caption: 'The reply streams in while the turn runs; the send button became Stop' })
  })

  await step('queued-input', async () => {
    await page.click('.foxwarm-chat-root [contenteditable="true"]')
    await page.keyboard.type('Also mention the new rounding of credits.')
    await sendDraft(page)
    await settle(page, 1000)
    await shot(page, { journey: 'J03', step: 'queued-input', caption: 'A message sent while the Agent works waits in the queue, with Run queued' })
  })

  await step('stop-continue', async () => {
    await tidepool.stop(ID)
    await tidepool.waitIdle(ID)
    await settle(page, 1000)
    await shot(page, { journey: 'J03', step: 'stop-continue', caption: 'A stopped turn is marked Interrupted, with Continue to resume it' })
  })

  await step('attachments', async () => {
    const input = await page.$('.foxwarm-chat-root input[type="file"]')
    if (!input) throw new Error('file input not found')
    await input.uploadFile(`${t.workspace}/docs/revenue-by-plan.png`)
    await page.click('.foxwarm-chat-root [contenteditable="true"]')
    await page.keyboard.type('What does this chart show?')
    await settle(page, 800)
    await shot(page, { journey: 'J03', step: 'attachments', caption: 'An image attached to a draft; the text can refer to it as FILE 1' })
    await sendDraft(page)
    await tidepool.waitIdle(ID)
    await settle(page, 1200)
    await shot(page, { journey: 'J03', step: 'attachments', caption: 'The sent image and the reply about it' })
  })

  await step('question', async () => {
    await tidepool.send(ID, 'Which plan names should the announcement use? Ask me.')
    await tidepool.waitFor(async () => (await tidepool.api('GET', `/sessions/${encodeURIComponent(ID)}/questions`)).questions?.some(question => question.status === 'open'), 'open question')
    await settle(page, 1500)
    await shot(page, { journey: 'J03', step: 'question', caption: 'The Agent asks: the question shows in the timeline and its options wait above the composer' })
  })

  const zh = await t.open({ locale: 'zh-CN' })
  await openSession(zh, ID)
  await step('question-zh', () => shot(zh, { journey: 'J03', step: 'question', caption: 'The same question in the Chinese interface' }))
  await modelPicker(zh, step)
}

async function sendDraft(page) {
  await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control')
}

async function modelPicker(page, step) {
  await step('model-picker', async () => {
    const trigger = (await page.evaluateHandle(() => [...document.querySelectorAll('.foxwarm-chat-root button')].find(button => button.textContent.includes('demo-model') && button.getClientRects().length) || null)).asElement()
    if (!trigger) throw new Error('model picker trigger not found')
    await trigger.click()
    await settle(page, 700)
    await shot(page, { journey: 'J02', step: 'model-picker', caption: 'Choosing the model and reasoning effort for this Session' })
    await page.keyboard.press('Escape')
    await settle(page, 300)
  })
}

async function turnUsage(page, step) {
  await step('turn-usage', async () => {
    const toggle = await page.$('.foxwarm-chat-root [data-conversation-usage-toggle]')
    if (!toggle) throw new Error('turn usage toggle not found')
    await toggle.click()
    await settle(page, 700)
    await shot(page, { journey: 'J09', step: 'turn-usage', caption: 'Token usage of one turn: input, cache, output and reasoning per request' })
    await toggle.click().catch(() => {})
    const context = await page.$('.foxwarm-chat-root [data-context-usage]')
    if (context) {
      await context.click()
      await settle(page, 700)
      await shot(page, { journey: 'J09', step: 'turn-usage', caption: 'How much of the context window the Session uses' })
      await page.keyboard.press('Escape')
    }
  })
}

