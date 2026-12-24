// J05 background work and Tasks, J06 a channel message and J07 memory warnings and recall,
// from the gallery Sessions the demo generator left running or finished.
import { shot } from '../../test/screenshots.mjs'
import { goHash, openSession, settle } from '../tour-host.mjs'

export default async function background(t) {
  const { step } = t
  for (const locale of ['en', 'zh-CN']) {
    const page = await t.open({ locale })
    const zh = locale !== 'en'
    await step(`running ${locale}`, async () => {
      await openSession(page, 'gallery/live', 2500)
      await shot(page, { journey: 'J05', step: 'running-command', caption: 'A command running in the background, with a message queued behind it' })
    })
    await step(`delegation ${locale}`, async () => {
      await openSession(page, 'gallery/delegation', 2500)
      await shot(page, { journey: 'J05', step: 'delegation', caption: 'Work split between a child Session with a Task and another Agent; the replies wake the parent' })
    })
    await step(`tasks ${locale}`, async () => {
      await goHash(page, 'tab/manage:tasks', 1800)
      await page.click('[data-task-scope="all"]').catch(() => {})
      await settle(page, 1000)
      const row = await page.$('[data-task-row], [data-task-id]')
      if (row) { await row.click(); await settle(page, 1000) }
      await shot(page, { journey: 'J05', step: 'tasks', caption: 'Session tasks: owner, state, notes and the result of each Task' })
    })
    await step(`overview ${locale}`, async () => {
      await goHash(page, 'tab/manage:overview', 3000)
      await shot(page, { journey: 'J05', step: 'overview', caption: 'Overview: what each Agent and Node is doing right now, and the last few minutes' })
    })
    if (zh) continue
    await step('activity', async () => {
      await goHash(page, 'tab/manage:activity', 2000)
      await shot(page, { journey: 'J05', step: 'activity', caption: 'Activity: every tool call with its Session, Node and result' })
    })
    await step('channel-message', async () => {
      await openSession(page, 'gallery/channels', 2500)
      await shot(page, { journey: 'J06', step: 'channel-message', caption: 'A message from a Matrix room, shown with its sender; the reply goes back to the room' })
    })
    await step('memory-warning', async () => {
      await openSession(page, 'gallery-peer/main', 2500)
      await shot(page, { journey: 'J07', step: 'memory-warning', caption: 'An Agent whose memory file has grown too large is flagged in its Session' })
    })
    await step('compaction-recall', async () => {
      await openSession(page, 'gallery/context', 2500)
      await shot(page, { journey: 'J07', step: 'compaction-recall', caption: 'Earlier turns folded into a context block, and a recall of the original' })
    })
  }
}
