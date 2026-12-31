import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, dispatchEvent() {} }

const { progressState, orderProgressCards, partitionProgressCards, parseTopicSubtree, chooseTopic, reusableTopic } = await loadTypeScriptModule('../src/simpleTopic.ts')
const { allowanceUsedShare } = await loadTypeScriptModule('../src/platformUsage.ts')
const { readSignedInAccount } = await loadTypeScriptModule('../src/accountLogin.ts')
const { approvalActionKind, approvalModelSummary } = await loadTypeScriptModule('../src/sessionApprovals.ts')
const { parseWebUiModeSettings } = await loadTypeScriptModule('../src/webUiMode.ts')
const { groupTopics } = await loadTypeScriptModule('../src/simpleTopic.ts')
const { reminderSchedule, reminderText, orderReminders, isTopicReminder } = await loadTypeScriptModule('../src/simpleReminders.ts')
const { cronRepeat, repeatText, timerRepeat } = await loadTypeScriptModule('../src/timerRepeat.ts')
const { backgroundItems, orderBackgroundItems, workMissing, readTopicWork, topicWorkReader, stopWork, stopState, canStop } = await loadTypeScriptModule('../src/simpleBackground.ts')
const { plainCommunicationText } = await loadTypeScriptModule('../src/components/sessionCommunications.ts')

const idle = { runtimeState: { state: 'idle' } }

test('progress cards show running, waiting for the user, done, failed and stopped', () => {
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'requesting-model' } }), 'running')
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'running-tool' } }), 'running')
  assert.equal(progressState({ id: 'a', ...idle, queueLength: 1 }), 'running')
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'waiting', waiting: { waitingFor: 'any-session' } } }), 'running')
  // Anything the user must answer or approve is waiting, whatever else the Session does.
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'waiting', waiting: { waitingFor: 'question' } } }), 'waiting')
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'running-tool', awaitingApproval: true, tool: { approval: { status: 'pending' } } } }), 'waiting')
  assert.equal(progressState({ id: 'a', ...idle, questions: { open: 1 } }), 'waiting')
  // Failures come first, including a final retry.
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'llm-failed' }, questions: { open: 1 } }), 'failed')
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'idle', retry: { final: true, attempt: 3, maxAttempts: 3 } } }), 'failed')
  // Idle: done without a Task or with a completed one; a cancelled or unfinished Task stopped.
  assert.equal(progressState({ id: 'a', ...idle }), 'done')
  assert.equal(progressState({ id: 'a', ...idle, task: { taskId: 't', title: 'T', status: 'completed' } }), 'done')
  assert.equal(progressState({ id: 'a', ...idle, task: { taskId: 't', title: 'T', status: 'cancelled' } }), 'stopped')
  assert.equal(progressState({ id: 'a', ...idle, task: { taskId: 't', title: 'T', status: 'active' } }), 'stopped')
  assert.equal(progressState({ id: 'a', runtimeState: { state: 'running-tool' }, task: { taskId: 't', title: 'T', status: 'active' } }), 'running')
  // Three days after the last message a wait counts only while it resumes by itself.
  const old = (waiting, more = {}) => progressState({ id: 'a', lastMessageTime: Date.now() - 4 * 86400000, runtimeState: { state: 'waiting', waiting }, ...more })
  assert.equal(old({ waitingFor: 'any-session' }), 'done')
  assert.equal(old({ waitingFor: 'input' }, { task: { taskId: 't', title: 'T', status: 'active' } }), 'stopped')
  assert.equal(old({ waitingFor: 'timeout', timeoutAt: Date.now() - 1000 }), 'done')
  assert.equal(old({ waitingFor: 'timeout', timeoutAt: Date.now() + 60000 }), 'running')
  assert.equal(old({ waitingFor: 'exec', waitExecIds: ['calm-otter'] }), 'running')
  assert.equal(old({ waitingFor: 'input' }, { queueLength: 1 }), 'running')
  assert.equal(old({ waitingFor: 'question' }, { questions: { open: 1 } }), 'waiting')
})

test('cards needing attention come first, newest first within a state', () => {
  const cards = orderProgressCards([
    { id: 'done-old', ...idle, lastMessageTime: 1 },
    { id: 'running', runtimeState: { state: 'running-tool' }, lastMessageTime: 5 },
    { id: 'failed', runtimeState: { state: 'llm-failed' }, lastMessageTime: 2 },
    { id: 'waiting', ...idle, questions: { open: 2 }, lastMessageTime: 1 },
    { id: 'done-new', ...idle, lastMessageTime: 9 },
  ])
  assert.deepEqual(cards.map(card => card.session.id), ['waiting', 'failed', 'running', 'done-new', 'done-old'])
})

test('finished work collapses once the user has written since, failures until opened', () => {
  const done = (id, at) => ({ id, ...idle, lastMessageTime: at })
  const failed = (id, at) => ({ id, runtimeState: { state: 'llm-failed' }, lastMessageTime: at })
  const stopped = (id, at) => ({ id, ...idle, task: { taskId: 't', title: 'x', status: 'active' }, lastMessageTime: at })
  const running = { id: 'run', runtimeState: { state: 'requesting-model' }, lastMessageTime: 10 }
  const sessions = [done('old', 50), done('new', 150), failed('f-old', 60), failed('f-new', 160), stopped('s-new', 170), running]
  const ids = part => part.map(card => card.session.id).sort()

  // Nothing known about the user's messages: everything shows.
  let result = partitionProgressCards(sessions, { since: 0, opened: {} })
  assert.deepEqual(ids(result.finished), [])

  // After a user message at 100: earlier done and failed work collapses; running work never does.
  result = partitionProgressCards(sessions, { since: 100, opened: {} })
  assert.deepEqual(ids(result.shown), ['f-new', 'new', 'run', 's-new'])
  assert.deepEqual(ids(result.finished), ['f-old', 'old'])

  // An opened failure collapses; a failure after the opening shows again; the open card stays.
  result = partitionProgressCards(sessions, { since: 100, opened: { 'f-new': 160, 's-new': 120 } })
  assert.deepEqual(ids(result.shown), ['new', 'run', 's-new'])
  result = partitionProgressCards(sessions, { since: 100, opened: { 'f-new': 160 } }, 'f-new')
  assert.ok(ids(result.shown).includes('f-new'))
  result = partitionProgressCards(sessions, { since: 100, opened: {} }, 'old')
  assert.ok(ids(result.shown).includes('old'))
})

test('a simple approval leads with the request summary or the kind of action', () => {
  assert.equal(approvalModelSummary({ args: { command: 'rm -r drafts', summary: ' Remove old drafts ' } }), 'Remove old drafts')
  assert.equal(approvalModelSummary({ args: { command: 'ls' } }), null)
  assert.equal(approvalModelSummary({ args: ['summary'] }), null)
  assert.equal(approvalActionKind({ name: 'exec' }), 'command')
  assert.equal(approvalActionKind({ name: 'run_script' }), 'command')
  assert.equal(approvalActionKind({ name: 'write' }), 'files')
  assert.equal(approvalActionKind({ name: 'apply_patch' }), 'files')
  assert.equal(approvalActionKind({ name: 'call_tool', invocationName: 'edit' }), 'files')
  assert.equal(approvalActionKind({ name: 'list_issues', source: 'mcp', server: 'github' }), 'external')
  assert.equal(approvalActionKind({ name: 'web_fetch' }), 'external')
  assert.equal(approvalActionKind({ name: 'send_to_session' }), 'other')
})

test('subtree responses parse defensively', () => {
  const parsed = parseTopicSubtree({ sessionId: 'root', sessions: [{ id: 'a' }, null, { name: 'x' }], requests: [{ sessionId: 'a', questions: null }], total: 4, truncated: true })
  assert.deepEqual(parsed.sessions.map(row => row.id), ['a'])
  assert.deepEqual(parsed.requests, [{ sessionId: 'a', questions: [], approvals: [] }])
  assert.equal(parsed.total, 4)
  assert.equal(parsed.truncated, true)
  assert.deepEqual(parseTopicSubtree(null), { sessionId: '', root: null, sessions: [], total: 0, truncated: false, requests: [] })
})

test('the remembered topic opens while it is still a topic, otherwise the newest', () => {
  const topics = [{ id: 'new' }, { id: 'old' }]
  assert.equal(chooseTopic(topics, 'old'), 'old')
  assert.equal(chooseTopic(topics, 'gone'), 'new')
  assert.equal(chooseTopic(topics, null), 'new')
  assert.equal(chooseTopic([], 'old'), null)
})

test('New topic reuses only a topic that is the same as a new one', () => {
  const topics = [
    { id: 'sending', messageCount: 0, latestMessageSeq: 0, busy: true, runtime: 'foxwarm' },
    { id: 'queued', messageCount: 0, latestMessageSeq: 0, queueLength: 1, runtime: 'foxwarm' },
    { id: 'external', messageCount: 0, latestMessageSeq: 0, runtime: 'acp' },
    { id: 'cleared', messageCount: 0, latestMessageSeq: 12, runtime: 'foxwarm' },
    { id: 'fresh', messageCount: 0, latestMessageSeq: 0, runtime: 'foxwarm' },
    { id: 'older-fresh', messageCount: 0, latestMessageSeq: 0, runtime: 'foxwarm' },
  ]
  assert.equal(reusableTopic(topics), 'fresh')
  assert.equal(reusableTopic(topics.slice(0, 4)), null)
  assert.equal(reusableTopic([{ id: 'unknown' }]), null)
})

test('the allowance share rounds down and stops at all of it', () => {
  assert.equal(allowanceUsedShare({ budgetUsd: 5, spentUsd: 0.32 }), 0.06)
  assert.equal(allowanceUsedShare({ budgetUsd: 5, spentUsd: 4.999 }), 0.99)
  assert.equal(allowanceUsedShare({ budgetUsd: 20, spentUsd: 1.4 }), 0.07)
  assert.equal(allowanceUsedShare({ budgetUsd: 20, spentUsd: 5.8 }), 0.29)
  assert.equal(allowanceUsedShare({ budgetUsd: 20, spentUsd: 19.9999999 }), 0.99)
  assert.equal(allowanceUsedShare({ budgetUsd: 20, spentUsd: 20 }), 1)
  assert.equal(allowanceUsedShare({ budgetUsd: 5, spentUsd: 5.2 }), 1)
  assert.equal(allowanceUsedShare({ budgetUsd: 0, spentUsd: 0 }), 0)
})

test('the signed-in account reads its name, picture and sign-in', () => {
  assert.deepEqual(readSignedInAccount({ id: 'a1', displayName: 'Alice Example', avatarUrl: 'https://avatars.example.test/a.png', identities: [{ provider: 'github', value: 'alice', emailVerified: false }] }),
    { displayName: 'Alice Example', avatarUrl: 'https://avatars.example.test/a.png', provider: 'github', handle: 'alice' })
  // Without a name, the handle stands in; an unknown provider shows no sign-in.
  assert.deepEqual(readSignedInAccount({ displayName: ' ', avatarUrl: null, identities: [{ provider: 'google', value: 'bob@example.test' }] }),
    { displayName: 'bob@example.test', avatarUrl: null, provider: 'google', handle: 'bob@example.test' })
  assert.deepEqual(readSignedInAccount({ displayName: 'Carol', identities: [{ provider: 'other', value: 'c' }] }), { displayName: 'Carol', avatarUrl: null, provider: null, handle: 'c' })
  assert.equal(readSignedInAccount({ identities: [] }), null)
  assert.equal(readSignedInAccount(undefined), null)
})

test('an absent or unknown mode is full, and only a pending full mode shows the choice', () => {
  assert.deepEqual(parseWebUiModeSettings(undefined), { mode: 'full', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'Simple' }), { mode: 'full', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'simple' }), { mode: 'simple', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'full', modeChoicePending: true }), { mode: 'full', choicePending: true })
  assert.deepEqual(parseWebUiModeSettings({ mode: 'simple', modeChoicePending: true }), { mode: 'simple', choicePending: false })
  assert.deepEqual(parseWebUiModeSettings({ modeChoicePending: 'yes' }), { mode: 'full', choicePending: false })
})

test('the sidebar groups topics by the local day of their last activity, in order', () => {
  const now = new Date(2026, 11, 19, 10, 30).getTime()
  const at = (day, hour) => new Date(2026, 11, day, hour).getTime()
  const topics = [{ id: 'a', lastMessageTime: at(19, 9) }, { id: 'b', lastMessageTime: at(19, 0) }, { id: 'c', lastMessageTime: at(18, 23) }, { id: 'd', lastMessageTime: at(18, 0) }, { id: 'e', lastMessageTime: at(17, 23) }, { id: 'new' }]
  assert.deepEqual(groupTopics(topics, now, 'new').map(({ group, topics }) => [group, topics.map(topic => topic.id)]), [['today', ['a', 'b', 'new']], ['yesterday', ['c', 'd']], ['earlier', ['e']]])
  // A topic without activity that isn't open is earlier; empty groups are left out.
  assert.deepEqual(groupTopics([{ id: 'x' }, { id: 'y', lastMessageTime: at(19, 1) }], now).map(({ group }) => group), ['today', 'earlier'])
  assert.deepEqual(groupTopics([], now), [])
})

test('timers read their common repeats in words, and nothing else', () => {
  assert.deepEqual(cronRepeat('0 19 * * 0'), { kind: 'weekly', day: 0, time: '7:00 PM' })
  assert.deepEqual(cronRepeat('30 9 * * 7'), { kind: 'weekly', day: 0, time: '9:30 AM' })
  assert.deepEqual(cronRepeat('0 9 * * 1-5'), { kind: 'weekdays', time: '9:00 AM' })
  assert.deepEqual(cronRepeat('0 9 1 * *'), { kind: 'monthly', day: 1, time: '9:00 AM' })
  assert.deepEqual(cronRepeat('15 * * * *'), { kind: 'hourly', minute: 15 })
  assert.deepEqual(cronRepeat('*/30 * * * *'), { kind: 'minutes', every: 30 })
  for (const cron of ['*/45 * * * *', '0 9 * 1 *', '0 9,18 * * *', '0 9 * * 1,3', '@daily', undefined]) assert.deepEqual(cronRepeat(cron), { kind: 'custom' }, String(cron))
  assert.deepEqual(['0 21 * * *', '0 19 * * 0', '0 9 1 * *', '*/30 * * * *', '0 9 * 1 *'].map(cron => repeatText(cronRepeat(cron))),
    ['Daily, 9:00 PM', 'Sundays, 7:00 PM', 'Monthly, day 1, 9:00 AM', 'Every 30 minutes', null])
})

test('a repeat is stated only when its time is known to hold on this device', () => {
  const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()
  const timer = { mode: 'cron', cron: '30 8 * * 1-5' }
  const text = row => repeatText(timerRepeat({ ...timer, ...row }))
  assert.equal(text({ nextRunAt: at(21, 8, 30) }), 'Weekdays, 8:30 AM')
  // The server's 8:30 falls at another time here, or nothing says when it falls.
  assert.equal(text({ nextRunAt: at(21, 16, 30) }), null)
  assert.equal(text({ nextRunAt: null, paused: true }), null)
  // A paused timer has no next run; its last one tells as much.
  assert.equal(text({ nextRunAt: null, paused: true, lastTriggeredAt: at(18, 8, 30) }), 'Weekdays, 8:30 AM')
  assert.equal(text({ nextRunAt: null, paused: true, timeZone: 'Asia/Tokyo' }), 'Weekdays, 8:30 AM')
})

test('a reminder row says what, how it repeats and when it comes next, or that it is paused', () => {
  const now = new Date(2026, 11, 19, 10, 0).getTime()
  const tomorrow = new Date(2026, 11, 20, 19, 0).getTime()
  const later = new Date(2026, 11, 23, 9, 0).getTime()
  const base = { id: 't', sessionId: 'main', action: 'message', message: 'Call Mum\nand ask about Sunday' }
  assert.equal(reminderText(base), 'Call Mum')
  assert.equal(reminderText({ ...base, message: '  ' }), 'Reminder')
  assert.equal(reminderText({ ...base, action: 'toolscript', message: undefined }), 'A scheduled check')
  // A repeat names its time, so only the next day follows; a one-off gives the time.
  assert.equal(reminderSchedule({ ...base, mode: 'cron', cron: '0 19 * * 0', nextRunAt: tomorrow }, now).text, 'Sundays, 7:00 PM · next tomorrow')
  assert.equal(reminderSchedule({ ...base, mode: 'cron', cron: '*/30 * * * *', nextRunAt: new Date(2026, 11, 19, 10, 30).getTime() }, now).text, 'Every 30 minutes · next Today 10:30 AM')
  assert.equal(reminderSchedule({ ...base, mode: 'once', at: tomorrow, nextRunAt: tomorrow }, now).text, 'Tomorrow 7:00 PM')
  assert.match(reminderSchedule({ ...base, mode: 'once', at: later, nextRunAt: later }, now).text, /^Wed, Dec 23, 9:00 AM$/)
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  assert.deepEqual(reminderSchedule({ ...base, mode: 'cron', cron: '0 21 * * *', paused: true, timeZone: zone }, now), { text: 'Paused · Daily, 9:00 PM', paused: true })
  // Without the schedule's zone (a server's own), the cron's time shows only where the next run
  // falls at it here too; otherwise the next run's full local date and time.
  const sevenAm = new Date(2026, 11, 20, 7, 0).getTime()
  assert.equal(reminderSchedule({ ...base, mode: 'cron', cron: '0 23 * * *', nextRunAt: sevenAm }, now).text, 'Repeats · next Tomorrow 7:00 AM')
  assert.equal(reminderSchedule({ ...base, mode: 'cron', cron: '0 7 * * 0', nextRunAt: sevenAm }, now).text, 'Sundays, 7:00 AM · next tomorrow')
  assert.equal(reminderSchedule({ ...base, mode: 'cron', cron: '0 7 * * 1', nextRunAt: sevenAm }, now).text, 'Repeats · next Tomorrow 7:00 AM')
  assert.equal(reminderSchedule({ ...base, mode: 'cron', cron: '0 7 * * 0', nextRunAt: sevenAm, timeZone: zone }, now).text, 'Sundays, 7:00 AM · next tomorrow')
  assert.deepEqual(reminderSchedule({ ...base, mode: 'cron', cron: '0 21 * * *', paused: true }, now), { text: 'Paused', paused: true })
  assert.deepEqual(reminderSchedule({ ...base, mode: 'once', at: tomorrow, paused: true }, now), { text: 'Paused', paused: true })
})

test('reminders are the topics\' timers, soonest first and paused ones last', () => {
  assert.equal(isTopicReminder({ id: 'a', sessionId: 'trip' }), true)
  assert.equal(isTopicReminder({ id: 'b', sessionId: 'trip_prices' }), true)
  assert.equal(isTopicReminder({ id: 'c', sessionId: 'ops/main' }), false)
  const rows = [{ id: 'p', paused: true, nextRunAt: 1 }, { id: 'late', nextRunAt: 30 }, { id: 'none' }, { id: 'soon', nextRunAt: 10 }]
  assert.deepEqual(orderReminders(rows).map(row => row.id), ['soon', 'late', 'none', 'p'])
})

test('background work is what runs or waits under a topic, waiting first, then the longest-running', () => {
  const subtree = { sessions: [
    { id: 'a', runtimeState: { state: 'running-tool' }, busyStartedAt: 30 },
    { id: 'b', runtimeState: { state: 'idle' } },
    { id: 'c', runtimeState: { state: 'requesting-model' }, busyStartedAt: 10 },
    { id: 'd', runtimeState: { state: 'idle' }, questions: { open: 1 }, lastMessageTime: 50 },
    { id: 'e', runtimeState: { state: 'llm-failed' } },
  ] }
  const items = backgroundItems(subtree, 'trip', 'Trip')
  assert.deepEqual(items.map(item => [item.session.id, item.state, item.topicName]), [['a', 'running', 'Trip'], ['c', 'running', 'Trip'], ['d', 'waiting', 'Trip']])
  assert.deepEqual(orderBackgroundItems(items).map(item => item.session.id), ['d', 'c', 'a'])
  assert.deepEqual(backgroundItems(null, 'trip', null), [])
})

test('a background view shows a Task\'s brief and result without the generated lines', () => {
  const assigned = body => ({ key: 'k', direction: 'received', peerSessionId: 'trip', message: body, task: { taskId: 'task_1a2b3c', event: 'assigned', recipient: 'owner' } })
  const lead = 'You have been assigned a task: task_1a2b3c — Find a hotel\nStatus: active\n'
  assert.equal(plainCommunicationText(assigned(lead + 'Near the lake.\n\nAdditional instruction:\nNear the lake.')), 'Near the lake.')
  assert.equal(plainCommunicationText(assigned(lead + 'Near the lake.\n\nAdditional instruction:\nUnder $200 a night.')), 'Near the lake.\n\nUnder $200 a night.')
  assert.equal(plainCommunicationText(assigned(lead + 'Near the lake.')), 'Near the lake.')
  const completed = { key: 'k', direction: 'sent', peerSessionId: 'trip', task: { taskId: 'task_1a2b3c', event: 'completed', recipient: 'creator' },
    message: 'Task completed: task_1a2b3c — Find a hotel\nStatus: completed\nThe Lakeside Inn, $180 a night.\n\nTask owner usage: wire; estimated cost unavailable.' }
  assert.equal(plainCommunicationText(completed), 'The Lakeside Inn, $180 a night.')
  // Anything else is shown as it is.
  assert.equal(plainCommunicationText({ key: 'k', direction: 'sent', peerSessionId: 'trip', message: 'Halfway there.' }), 'Halfway there.')
})

test('Stop is offered while work runs, not while it only waits for an answer', () => {
  assert.equal(canStop({ busy: true }), true)
  assert.equal(canStop({ busy: false }), false)
  assert.equal(canStop({}), false)
})

test('one Stop per piece of work and turn: stopped, nothing to stop, or failed', async () => {
  const realFetch = globalThis.fetch
  const answer = (status, body) => async () => ({ ok: status < 300, status, json: async () => body })
  try {
    globalThis.fetch = answer(200, { stoppedCurrent: true, abortedInFlight: true })
    const request = stopWork('trip_hotel', 5)
    assert.deepEqual(stopState('trip_hotel', 5), { stopping: true, failed: false }, 'in flight')
    await request
    assert.deepEqual(stopState('trip_hotel', 5), { stopping: true, failed: false }, 'until that turn is over')
    assert.deepEqual(stopState('trip_hotel', 6), { stopping: false, failed: false }, 'a new turn starts clean')
    assert.deepEqual(stopState('trip_prices', 5), { stopping: false, failed: false }, 'other work is untouched')
    // Already idle: nothing was stopped, so nothing stays Stopping.
    globalThis.fetch = answer(200, { stoppedCurrent: false, abortedInFlight: false })
    await stopWork('trip_dates', 7)
    assert.deepEqual(stopState('trip_dates', 7), { stopping: false, failed: false })
    globalThis.fetch = answer(500, {})
    await stopWork('trip_prices', 3)
    assert.deepEqual(stopState('trip_prices', 3), { stopping: false, failed: true })
  } finally { globalThis.fetch = realFetch }
})

test('other topics are read one at a time, and switching from A to B reads A next', async () => {
  const realFetch = globalThis.fetch
  const reads = []
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    const id = decodeURIComponent(url.match(/sessions\/([^/]+)\/subtree/)[1])
    reads.push({ id, signal: init.signal, fail: () => reject(new Error('offline')),
      finish: () => resolve({ ok: true, status: 200, json: async () => ({ sessionId: id, root: { id }, sessions: [{ id: `${id}-work` }], total: 1, truncated: false, requests: [] }) }) })
  })
  const tick = () => new Promise(resolve => setTimeout(resolve, 5))
  const rows = ids => () => ids.map(id => ({ id, backgroundBusy: 1 }))
  const applied = []
  const apply = id => applied.push(id)
  try {
    // A is open: B and C are the other topics, and B's read is slow.
    const withAOpen = topicWorkReader(rows(['b', 'c']), apply, null)
    withAOpen.request()
    await tick()
    assert.deepEqual(reads.map(read => read.id), ['b'])
    // The page opens B.
    withAOpen.stop()
    const withBOpen = topicWorkReader(rows(['c', 'a']), apply, 'a')
    withBOpen.request()
    await tick()
    assert.equal(reads[0].signal.aborted, true)
    assert.deepEqual(reads.map(read => read.id), ['b', 'a'])
    reads[0].finish()
    reads[1].fail()
    await tick()
    assert.deepEqual(reads.map(read => read.id), ['b', 'a', 'c'], 'a failed topic does not hold up the next')
    reads[2].finish()
    await tick()
    assert.deepEqual(applied, ['c'])
    withBOpen.stop()
  } finally { globalThis.fetch = realFetch }
})

test('background work beyond the first subtree page is read from the next pages, within a limit', async () => {
  const running = id => ({ id, busy: true, runtimeState: { state: 'requesting-model' } })
  const done = id => ({ id, runtimeState: { state: 'idle' } })
  assert.equal(workMissing([done('a'), running('b')], 1, 0), false)
  assert.equal(workMissing([done('a')], 1, 0), true)
  assert.equal(workMissing([{ id: 'q', runtimeState: { state: 'idle' }, questions: { open: 1 } }], 0, 1), false)
  const realFetch = globalThis.fetch
  const requested = []
  const pages = [[done('a'), done('b')], [done('c'), done('d')], [running('e'), done('f')], [done('g')]]
  globalThis.fetch = async url => {
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset') ?? 0)
    requested.push(offset)
    const sessions = pages[offset / 2] ?? []
    return { ok: true, status: 200, json: async () => ({ sessionId: 'trip', root: { id: 'trip' }, sessions, total: 7, truncated: offset + sessions.length < 7, requests: [] }) }
  }
  try {
    assert.deepEqual((await readTopicWork('trip', 1, 0)).map(session => session.id), ['a', 'b', 'c', 'd', 'e', 'f'])
    assert.deepEqual(requested, [0, 2, 4], 'stops once the counted work is found')
    requested.length = 0
    assert.deepEqual((await readTopicWork('trip', 0, 0)).map(session => session.id), ['a', 'b'])
    assert.deepEqual(requested, [0], 'nothing missing, one page')
    requested.length = 0
    await readTopicWork('trip', 2, 0)
    assert.deepEqual(requested, [0, 2, 4, 6], 'to the end when the work is not there')
  } finally { globalThis.fetch = realFetch }
})
