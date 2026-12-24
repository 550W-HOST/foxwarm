// A fictional hour of work for the Sessions Timeline: a release lead with three child Sessions
// (one with a child of its own) and an unrelated report. It has parallel tools, a running call, a
// failure, a 35-minute idle stretch, one dense turn and a model whose cost isn't recorded.
const SECOND = 1000
const MINUTE = 60 * SECOND

export const WATERFALL_SESSIONS = [
  { id: 'release-lead', displayName: 'Release 2.4' },
  { id: 'api-migration', displayName: 'API migration', parent: 'release-lead' },
  { id: 'docs-refresh', displayName: 'Docs refresh', parent: 'release-lead' },
  { id: 'test-triage', displayName: 'Test triage', parent: 'release-lead' },
  { id: 'upload-repro', displayName: 'Upload repro', parent: 'test-triage' },
  { id: 'weekly-report', displayName: 'Weekly report' },
]
const OPUS = 'anthropic/claude-opus-5-6', SONNET = 'anthropic/claude-sonnet-5-6', GPT = 'openai/gpt-6.2-sol', LOCAL = 'workshop/qwen4-coder'
// USD per million cached, input and output tokens; the local model has no price.
const PRICES = { [OPUS]: [0.5, 5, 25], [SONNET]: [0.3, 3, 15], [GPT]: [0.2, 2, 10] }

/** The whole recorded hour before `now`; `running: false` ends all work before `now`. */
export function waterfallData(now, { running = true } = {}) {
  const events = []
  const links = []
  const seqs = new Map()
  const next = id => { const seq = (seqs.get(id) ?? 0) + 1; seqs.set(id, seq); return seq }
  // A model call; returns a function that adds its tool calls. Times are seconds before `now`.
  const model = (sessionId, modelId, ago, seconds, preview, output = 300, phase = 'commentary') => {
    const seq = next(sessionId)
    const cachedTokens = 18_000 + seq * 420, inputTokens = 900 + (seq * 137) % 1400
    const price = PRICES[modelId]
    const cost = price && (cachedTokens * price[0] + inputTokens * price[1] + output * price[2]) / 1e6
    const start = now - ago * SECOND
    const event = { sessionId, seq, kind: 'llm', start, end: start + seconds * SECOND, calls: 0, preview, modelId, usage: { cachedTokens, inputTokens, outputTokens: output, ...(cost === undefined ? {} : { cost }) } }
    if (preview) event.phase = phase
    events.push(event)
    const toolSeq = next(sessionId)
    return (name, toolAgo, toolSeconds, toolPreview, extra = {}) => {
      event.calls++
      const at = now - toolAgo * SECOND
      events.push({ sessionId, seq: toolSeq, kind: 'tool', name, start: at, end: at + toolSeconds * SECOND, status: 'ok', call: event.calls, callSeq: seq, preview: toolPreview, ...extra })
    }
  }
  const [lead, api, docs, triage, repro, report] = WATERFALL_SESSIONS.map(session => session.id)

  // An hour ago: planning and the first two children.
  let tool = model(lead, OPUS, 3500, 14, 'Splitting the release into an API migration and a docs refresh.', 620)
  tool('read', 3485, 1.2, 'CHANGELOG.md'); tool('exec', 3485, 3.4, 'git log --oneline v2.3..HEAD')
  tool = model(lead, OPUS, 3479, 11, 'Two parts can run side by side.', 540)
  tool('create_child_session', 3467, 0.6, 'api-migration · Move the storage API to v2'); tool('create_child_session', 3466, 0.5, 'docs-refresh · Update the storage guide')
  model(lead, OPUS, 3463, 6, 'Both are running; I will review their results.', 160, 'final_answer')
  tool = model(api, SONNET, 3462, 8, 'Reading the current storage API first.')
  tool('read', 3453, 0.8, 'src/storage/client.ts'); tool('read', 3453, 1.1, 'src/storage/types.ts'); tool('exec', 3453, 15, 'rg -n "storage\\.put" src')
  tool = model(api, SONNET, 3436, 19, 'The call sites fall into three groups.', 900)
  tool('edit', 3416, 0.7, 'src/storage/client.ts'); tool('edit', 3416, 0.7, 'src/storage/types.ts')
  tool = model(api, SONNET, 3413, 12, '')
  tool('exec', 3400, 74, 'npm test -- storage')
  tool = model(api, SONNET, 3325, 9, 'Storage tests pass; starting the full build.')
  tool('exec', 3315, 2.2, 'gh workflow run build.yml')
  model(api, SONNET, 3312, 5, 'The build runs in CI now; I will continue when it reports.', 140, 'final_answer')
  tool = model(docs, LOCAL, 3460, 21, 'Collecting the pages that mention the old API.')
  tool('exec', 3438, 1.5, 'rg -l "storage v1" docs'); tool('read', 3438, 0.9, 'docs/storage.md')
  tool = model(docs, LOCAL, 3435, 48, 'Rewriting the storage guide around buckets.', 2100)
  tool('write', 3386, 0.6, 'docs/storage.md')
  model(docs, LOCAL, 3384, 14, 'The storage guide is updated.', 210, 'final_answer')
  tool = model(report, GPT, 3400, 10, 'Collecting this week\u2019s numbers.')
  tool('web_search', 3389, 6, 'release cadence benchmarks'); tool('exec', 3389, 12, 'python3 scripts/weekly.py')
  model(report, GPT, 3376, 22, 'The weekly report is ready.', 800, 'final_answer')

  // Idle while CI builds, then the results come in.
  tool = model(lead, OPUS, 660, 9, 'CI is green except one flaky upload test.')
  tool('exec', 650, 7, 'gh run view --log-failed'); tool('create_child_session', 650, 0.6, 'test-triage · Find out why the upload test is flaky')
  model(lead, OPUS, 642, 7, 'The API migration can move to the remaining call sites.', 280, 'final_answer')
  tool = model(triage, GPT, 640, 16, 'Three suspects: temp directory, timer, network stub.')
  tool('exec', 623, 41, 'npm test -- upload --repeat 20', { status: 'error', error: 'exit 1' }); tool('read', 623, 1, 'test/upload.test.ts'); tool('read', 623, 1.3, 'test/helpers/tmp.ts')
  tool = model(triage, GPT, 581, 18, 'It fails 3 times in 20; isolating it in its own session.', 520)
  tool('create_child_session', 562, 0.6, 'upload-repro · Reproduce with a fixed seed')
  model(triage, GPT, 560, 5, 'Waiting for the reproduction.', 90, 'final_answer')
  tool = model(repro, SONNET, 558, 13, 'Writing a minimal reproduction.')
  tool('write', 544, 0.5, 'test/upload.repro.ts')
  tool = model(repro, SONNET, 542, 8, '')
  tool('run_script', 533, 64, 'for seed in range(5): run the reproduction', { subCalls: [0, 1, 2, 3, 4].map(n => ({ n: n + 1, name: 'exec', start: now - (532 - n * 12.5) * SECOND, end: now - (521 - n * 12.5) * SECOND, status: n === 3 ? 'failed' : 'completed' })) })
  model(repro, SONNET, 467, 15, 'Seed 4 reproduces it: two tests share one temp directory.', 380, 'final_answer')

  // One dense turn: 48 short model calls with two or three quick tools each.
  let ago = 455
  for (let index = 0; index < 48; index++) {
    const thinking = 2.2 + (index * 7) % 5 * 0.5
    tool = model(api, SONNET, ago, thinking, index % 9 ? '' : `Moving call site ${index + 1} of 48.`, 120)
    ago -= thinking + 0.1
    tool('read', ago, 0.4, `src/features/part-${index + 1}.ts`); tool('edit', ago - 0.5, 0.5, `src/features/part-${index + 1}.ts`)
    if (index % 4 === 3) tool('exec', ago - 1.1, 1.2, 'npx tsc --noEmit --incremental')
    ago -= index % 4 === 3 ? 2.4 : 1.2
  }
  tool = model(api, SONNET, ago, 12, 'All 48 call sites are moved; running the whole suite.', 260)
  tool('exec', ago - 13, 58, 'npm test')
  const last = ago - 72
  model(api, SONNET, last, 9, 'The migration is complete and the suite passes.', 300, 'final_answer')

  tool = model(triage, GPT, 126, 17, 'Each test needs its own temp directory.', 640)
  tool('edit', 108, 0.6, 'test/helpers/tmp.ts'); tool('edit', 108, 0.7, 'test/upload.test.ts')
  tool = model(triage, GPT, 106, 9, 'Repeating the test 200 times to confirm.', 180)
  if (!running) tool('exec', 96, 90, 'npm test -- upload --repeat 200')
  tool = model(lead, OPUS, 84, 16, 'Migration done; checking the diff before the release notes.', 480)
  tool('exec', 67, 4, 'git diff --stat main'); tool('read', 67, 1.1, 'docs/storage.md'); tool('web_search', 67, 19, 'storage v2 breaking changes format')
  tool = model(lead, OPUS, 47, 12, 'Drafting the notes while the last test repeats.', 700)
  tool('write', 34, 0.6, 'docs/releases/2.4.md')

  const link = (key, kind, from, to, at, preview) => links.push({ key, kind, from: { sessionId: from, seq: 1, call: 1, at: now - at * SECOND }, to: { sessionId: to, seq: 1, at: now - at * SECOND + 400 }, sentAt: now - at * SECOND, consumedAt: now - at * SECOND + 400, pairing: 'exact', preview })
  link('spawn-api', 'spawn', lead, api, 3467, ''); link('spawn-docs', 'spawn', lead, docs, 3466, ''); link('spawn-triage', 'spawn', lead, triage, 650, ''); link('spawn-repro', 'spawn', triage, repro, 562, '')

  const first = id => Math.min(...events.filter(event => event.sessionId === id).map(event => event.start))
  const sessions = WATERFALL_SESSIONS.map(({ id, displayName, parent }) => ({ id, displayName, agent: 'main', parentSessionId: parent, createdAt: first(id), firstSeq: 1, lastSeq: seqs.get(id), maxSeq: seqs.get(id), busy: false, runtimeState: { state: 'idle', busy: false, queueLength: 0 } }))
  if (running) {
    Object.assign(sessions[0], { busy: true, runtimeState: { state: 'requesting-model', busy: true, queueLength: 0, since: now - 33 * SECOND, active: { modelKey: OPUS } } })
    Object.assign(sessions[3], { busy: true, runtimeState: { state: 'running-tool', busy: true, queueLength: 0, tool: { name: 'exec', startedAt: now - 96 * SECOND, argsPreview: 'npm test -- upload --repeat 200' } } })
  }
  return { version: 2, generatedAt: now, sessions, peers: [], events, links, cursors: Object.fromEntries(seqs) }
}

/** The answer of POST /api/session-sequence for a request body, in pages of `pageMinutes`. */
export function waterfallResponse(body, now, { pageMinutes = 15, ...options } = {}) {
  const all = waterfallData(now, options)
  if (body.after) return { ...all, mode: 'incremental', events: [], links: [] }
  const end = Math.floor(now / MINUTE) * MINUTE + MINUTE
  const to = body.before?.at ?? end
  const oldest = Math.floor(Math.min(...all.events.map(event => event.start)) / MINUTE) * MINUTE
  // A page ends where rows are, so an idle stretch belongs to the page before it.
  let from = Math.max(oldest, to - pageMinutes * MINUTE)
  if (!all.events.some(event => event.end >= from && event.end < to)) from = oldest
  const inside = time => time >= from && time < to
  const events = all.events.filter(event => inside(event.end))
  const ids = new Set(events.map(event => event.sessionId))
  const hasMore = from > oldest
  return { ...all, mode: 'page', events, sessions: all.sessions.filter(session => ids.has(session.id) || !body.before && session.busy), links: all.links.filter(link => inside(link.consumedAt)), range: { from, to: body.before ? to : null }, hasMore, next: hasMore ? { at: from } : null }
}
