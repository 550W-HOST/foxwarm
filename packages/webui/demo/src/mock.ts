// Browser-side stand-in for the Foxwarm server in the static WebUI demo.
// Read requests are answered from the recorded snapshot; requests that would
// change state are refused with a short read-only notice.

import { inspectModelsYaml } from '../../src/setupModels'

type Json = any
type Recorded = { status: number; body: Json }
type Binary = { type: string; base64: string }
type DemoConversation = Record<string, { page: Json; details: Record<string, Json> }>

export type DemoSnapshot = {
  recordedAt: number
  sessions: string[]
  rows: Record<string, Json>
  realtime: Record<string, Json[]>
  byId: Record<string, Json>
  activity: Record<string, Json>
  children: Record<string, Json[]>
  revision: string
  conversation: Record<string, DemoConversation>
  get: Record<string, Recorded>
  post: Record<string, Recorded>
  binary: Record<string, Binary>
}

export const READ_ONLY_MESSAGE = 'Demo mode — read-only'

const deploymentBase = () => {
  const path = window.location.pathname.replace(/\/$/, '')
  return path
}

function json(body: Json, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function sortedQuery(search: URLSearchParams): string {
  return [...search.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('&')
}

let noticeTimer: number | undefined
export function showReadOnlyNotice(): void {
  let notice = document.getElementById('foxwarm-demo-notice')
  if (!notice) {
    notice = document.createElement('div')
    notice.id = 'foxwarm-demo-notice'
    notice.setAttribute('role', 'status')
    notice.setAttribute('aria-live', 'polite')
    notice.style.cssText = 'position:fixed;left:50%;bottom:24px;z-index:2147483000;transform:translateX(-50%);padding:8px 16px;border-radius:999px;background:rgba(28,25,23,.92);color:#fafaf9;font:500 13px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.25);pointer-events:none;transition:opacity .2s;opacity:0'
    document.body.appendChild(notice)
  }
  notice.textContent = READ_ONLY_MESSAGE
  notice.style.opacity = '1'
  window.clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(() => { if (notice) notice.style.opacity = '0' }, 2400)
}

export function createDemoServer(snapshot: DemoSnapshot) {
  const base = deploymentBase()
  const apiBase = `${base}/api`
  const downloadPath = `${base}/download`
  const objectUrls = new Map<string, string>()
  const getIndex = new Map<string, Map<string, Recorded>>()
  for (const [key, value] of Object.entries(snapshot.get)) {
    const url = new URL(key, 'http://demo.invalid')
    let byQuery = getIndex.get(url.pathname)
    if (!byQuery) getIndex.set(url.pathname, byQuery = new Map())
    byQuery.set(sortedQuery(url.searchParams), value)
  }
  const known = new Set(snapshot.sessions)

  function binaryUrl(key: string): string | null {
    const cached = objectUrls.get(key)
    if (cached) return cached
    const entry = snapshot.binary[key]
    if (!entry) return null
    const bytes = Uint8Array.from(atob(entry.base64), char => char.charCodeAt(0))
    const url = URL.createObjectURL(new Blob([bytes], { type: entry.type }))
    objectUrls.set(key, url)
    return url
  }

  // Maps an API or download URL to the recorded resource it names, if any.
  function binaryKey(url: URL): string | null {
    if (url.origin !== window.location.origin) return null
    if (url.pathname === downloadPath) {
      const path = url.searchParams.get('path')
      return path ? `path:${path}` : null
    }
    if (!url.pathname.startsWith(`${apiBase}/`)) return null
    // The file viewer and file-link menu read Node files through Code's read route; the demo
    // has the recorded downloads of the Main server.
    if (url.pathname === `${apiBase}/vscode-web/fs/read-file`) {
      const path = url.searchParams.get('path')
      return path ? `path:${path}` : null
    }
    let path = url.pathname.slice(apiBase.length).replace(/\/download$/, '')
    const scoped = /^\/sessions\/[^/]+(\/blobs\/.+)$/.exec(path)
    if (scoped) path = scoped[1]
    return `api:${path}`
  }

  function resourceUrl(value: string): string | null {
    try {
      const key = binaryKey(new URL(value, window.location.href))
      return key ? binaryUrl(key) : null
    } catch {
      return null
    }
  }

  function handlesUrl(url: URL): boolean {
    return url.origin === window.location.origin && (url.pathname.startsWith(`${apiBase}/`) || url.pathname === downloadPath)
  }

  // The recording holds the Time (tree) Sidebar; the Flat mode is computed from its rows the
  // way the server orders them. Phones open the Flat mode by default.
  const compareIds = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
  const listKey = (row: Json) => [
    row.pinned ? 0 : 1,
    row.archived ? 1 : 0,
    -(row.lastMessageTime || 0),
  ]
  const byListKey = (a: Json, b: Json) => {
    const left = listKey(a)
    const right = listKey(b)
    for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return left[index] - right[index]
    return compareIds(a.id, b.id)
  }
  function computedSidebar(params: URLSearchParams): Json | null {
    const mode = params.get('mode')
    if (mode !== 'time' && mode !== 'flat-time') return null
    const recordedParams = new URLSearchParams(params)
    recordedParams.set('mode', 'time')
    const sidebar = getIndex.get('/session-list/sidebar')
    let recorded = sidebar?.get(sortedQuery(recordedParams))
    if (!recorded) {
      recordedParams.delete('focusSessionId')
      recorded = sidebar?.get(sortedQuery(recordedParams))
    }
    if (!recorded || recorded.status !== 200) return null
    if (mode === 'time') return recorded.body
    const limit = Number(params.get('limit')) || 50
    // Flat lists every Session at the top level by its own last message time.
    const sessions = snapshot.sessions.map(id => snapshot.rows[id]).filter(Boolean).sort(byListKey).slice(0, limit)
    return { ...recorded.body, mode, scope: 'flat', sessions, children: [], nextCursor: null }
  }

  // The showcase has no proposals and runs no reviews. Unless the snapshot recorded these reads,
  // they answer as a quiet installation: nothing open, nothing running, review off for every
  // Agent. Turning review on, deciding or starting a review are writes and get the read-only notice.
  const agentNames = (): string[] => {
    const agents = getIndex.get('/agents')?.get('')?.body?.agents
    return Array.isArray(agents) ? agents.map((agent: Json) => agent?.id || agent?.agentId || agent?.name).filter((name: unknown) => typeof name === 'string') : []
  }
  const quietAgent = (name: string) => ({ name, review: false, facts: 'off', factsRunning: false })
  function quietProposals(path: string): Json | null {
    if (path === '/proposals/summary') return { openCount: 0, reviewing: [] }
    if (path === '/proposals') return { proposals: [], openCount: 0, agents: agentNames().map(name => ({ ...quietAgent(name), open: 0 })) }
    const agent = /^\/proposals\/agents\/([^/]+)$/.exec(path)
    if (agent) {
      const name = decodeURIComponent(agent[1])
      return { ...quietAgent(name), family: [name], runs: [] }
    }
    const review = /^\/sessions\/([^/]+)\/review$/.exec(path)
    if (review) {
      const sessionId = decodeURIComponent(review[1])
      return { sessionId, agent: sessionId.split('/')[0], review: false, running: false, reviewedThrough: null, runs: [] }
    }
    return null
  }

  // A Session's subtree (the Session panel and simple mode) from the recorded rows and children,
  // with the open requests of any recorded question views in it.
  function computedSubtree(sessionId: string, limit: number): Json | null {
    const root = snapshot.rows[sessionId]
    if (!root) return null
    const sessions: Json[] = []
    const visit = (id: string) => {
      for (const row of snapshot.children[id] || []) {
        if (!row?.id || sessions.some(item => item.id === row.id)) continue
        sessions.push(snapshot.rows[row.id] ?? row)
        visit(row.id)
      }
    }
    visit(sessionId)
    const requests = [root, ...sessions].flatMap((row: Json) => {
      const view = getIndex.get(`/sessions/${encodeURIComponent(row.id)}/questions`)?.get('')?.body
      const questions = (view?.questions || []).filter((record: Json) => record?.status === 'open')
      const approvals = (view?.approvals || []).filter((record: Json) => record?.status === 'pending')
      return questions.length + approvals.length
        ? [{ sessionId: row.id, displayName: row.displayName, parentSessionId: row.parentSessionId, revision: view.revision, waitingQuestionIds: view.waitingQuestionIds, questions, approvals }]
        : []
    })
    return { version: 1, sessionId, root, total: sessions.length, truncated: sessions.length > limit, sessions: sessions.slice(0, limit), requests }
  }

  function answerGet(url: URL): Response {
    const path = url.pathname.slice(apiBase.length)
    if (path === '/auth/session') return json({ role: 'admin' })
    if (path === '/auth/methods') return json({ providers: [] })
    if (path === '/live/status') return json({ enabled: false, model: null, service: null })
    if (path === '/platform-usage') return json({}, 404)
    // One Session's timers, from the recorded list of all.
    const timerOwner = path === '/timers' && url.searchParams.get('sessionId')
    const allTimers = timerOwner && snapshot.get['/timers']?.body
    if (allTimers) return json({ ...allTimers, timers: (allTimers.timers || []).filter((timer: Json) => timer.sessionId === timerOwner) })
    const conversation = /^\/sessions\/([^/]+)\/history\/conversation(\/details)?$/.exec(path)
    if (conversation) {
      const params = url.searchParams
      const key = `commentary=${params.get('commentary') ?? 1}&communications=${params.get('communications') ?? 'all'}&usage=${params.get('usage') ?? 1}`
      const capture = snapshot.conversation[decodeURIComponent(conversation[1])]?.[key]
      if (!capture) return json({}, 404)
      const { page, details } = capture
      if (conversation[2]) return json(details[params.get('row')!] ?? {}, details[params.get('row')!] ? 200 : 404)
      const seq = Number(params.get('aroundSeq'))
      const target = seq && (page.rows.find((row: Json) => !row.activity && row.seq === seq)?.key
        ?? Object.values(details).find(detail => detail.messages.some((message: Json) => message.__meta?.seq === seq))?.row)
      return json(target ? { ...page, target } : page)
    }
    const recorded = getIndex.get(path)?.get(sortedQuery(url.searchParams))
    if (recorded) return json(recorded.body, recorded.status)

    const find = /^\/sessions\/([^/]+)\/history\/find$/.exec(path)
    if (find) {
      const query = (url.searchParams.get('query') || '').toLowerCase()
      const capture = snapshot.conversation[decodeURIComponent(find[1])]?.['commentary=1&communications=all&usage=1']
      const messages: Json[] = capture?.page.rows.flatMap((row: Json) => row.message ? [row.message] : capture.details[row.key]?.messages ?? []) ?? []
      const hits = messages.filter(message => message.__meta?.seq && JSON.stringify(message.parts).toLowerCase().includes(query))
      const matches = [...new Set(hits.map(message => message.__meta.seq))].reverse()
      return json({ matches, examined: messages.length, nextBeforeSeq: null })
    }
    const history = /^\/sessions\/([^/]+)\/history$/.exec(path)
    if (history && url.searchParams.has('tail')) {
      const entry = getIndex.get(path)?.get('tail=100')
      if (entry) return json(entry.body, entry.status)
    }
    if (path === '/session-list/sidebar') {
      const computed = computedSidebar(url.searchParams)
      if (computed) return json(computed)
    }
    if (path === '/session-list/sidebar' || path === '/session-list/architecture') {
      const params = new URLSearchParams(url.searchParams)
      params.delete('focusSessionId')
      const entry = getIndex.get(path)?.get(sortedQuery(params))
      if (entry) return json(entry.body, entry.status)
    }
    if (path === '/session-list/search') {
      const query = (url.searchParams.get('q') || url.searchParams.get('query') || '').trim().toLowerCase()
      const limit = Number(url.searchParams.get('limit')) || 50
      const offset = Number(url.searchParams.get('offset')) || 0
      const terms = query.split(/\s+/).filter(Boolean)
      const matches = snapshot.sessions.map(id => snapshot.rows[id]).filter(row => row && terms.every(term => `${row.id} ${row.displayName || ''} ${row.agent || ''}`.toLowerCase().includes(term)))
      return json({ version: 1, revision: snapshot.revision, sessions: matches.slice(offset, offset + limit), total: matches.length, hasMore: matches.length > offset + limit, matches: {}, parentNames: {} })
    }
    // A recorded file is a file; anything else is unavailable, which the file-link menu and viewer show.
    if (path === '/vscode-web/fs/stat') {
      const entry = snapshot.binary[`path:${url.searchParams.get('path') ?? ''}`]
      return entry ? json({ type: 1, ctime: 0, mtime: 0, size: Math.floor(entry.base64.length * 3 / 4) }) : json({ error: 'File unavailable' }, 404)
    }
    // The @ menu lists the recorded files' folders.
    if (path === '/vscode-web/fs/read-directory') {
      const folder = (url.searchParams.get('path') ?? '').replace(/\/$/, '')
      const names = new Map<string, number>()
      for (const key of Object.keys(snapshot.binary)) {
        if (!key.startsWith(`path:${folder}/`)) continue
        const rest = key.slice(`path:${folder}/`.length)
        const name = rest.split('/')[0]
        if (name) names.set(name, rest === name ? 1 : 2)
      }
      return names.size ? json({ entries: [...names].map(([name, type]) => ({ name, type })) }) : json({ error: 'Folder unavailable', code: 'FileNotFound' }, 404)
    }
    if (path === '/vscode-web/fs/read-file') return json({ error: 'File unavailable' }, 404)
    const state = /^\/sessions\/([^/]+)\/state$/.exec(path)
    if (state) {
      const row = snapshot.rows[decodeURIComponent(state[1])]
      if (row) return json(row)
    }
    const subtree = /^\/sessions\/([^/]+)\/subtree$/.exec(path)
    if (subtree) {
      const computed = computedSubtree(decodeURIComponent(subtree[1]), Number(url.searchParams.get('limit')) || 50)
      if (computed) return json(computed)
    }
    // The Session panel: a Session's Tasks from every recorded Task list, and no file activity
    // (the demo records no activity index).
    if (path === '/tasks' && url.searchParams.has('sessionId')) {
      const sessionId = url.searchParams.get('sessionId')
      const status = url.searchParams.get('status')
      const limit = Number(url.searchParams.get('limit')) || 50
      const seen = new Map<string, Json>()
      for (const entry of getIndex.get('/tasks')?.values() ?? []) for (const task of entry.body?.tasks || []) if (task?.id && !seen.has(task.id)) seen.set(task.id, task)
      const tasks = [...seen.values()].filter(task => (task.ownerSessionId === sessionId || task.createdBySessionId === sessionId)
        && (status ? task.status === status : task.status === 'open' || task.status === 'active'))
      return json({ tasks: tasks.slice(0, limit), total: tasks.length })
    }
    // No recorded question belongs to a Session with an unfinished Task.
    if (path === '/tasks/waiting') return json({ tasks: [] })
    if (/^\/tasks\/[^/]+\/files$/.test(path)) return json({ sent: [], sentMore: false, changed: [], changedMore: false })
    if (/^\/sessions\/[^/]+\/files$/.test(path)) {
      const empty = { items: [], total: 0 }
      return json({ changed: empty, memory: empty, sent: empty, coverage: { complete: true }, cwd: null, cwdNode: 'master' })
    }
    const proposals = quietProposals(path)
    if (proposals) return json(proposals)
    if (path === '/setup/models/services') return json({ version: 1, asOf: '', services: [], models: [] })
    if (path === '/history/search') return json({ error: 'History search is not available in the demo.', code: 'DEMO_UNAVAILABLE' }, 503)
    // The visitor has seen every recorded result, so no Session is marked as new.
    if (path === '/session-list/seen') return json({ since: Number.MAX_SAFE_INTEGER, seen: {} })
    // Recorded usage depends on the visitor's current day, so the demo leaves the status bar Total out.
    if (path === '/usage') return json({ error: 'Usage is not available in the demo.', code: 'DEMO_UNAVAILABLE' }, 503)
    // The App probes Code's roots at startup; without an answer it keeps the master target, as file mode has.
    if (path === '/vscode-web/fs/workspace-roots') return json({ error: 'Code is not available in the demo.', code: 'DEMO_UNAVAILABLE' }, 503)
    console.warn('[Foxwarm demo] No recorded answer for', `${path}${url.search}`)
    return json({ error: 'Not available in the demo.', code: 'DEMO_UNAVAILABLE' }, 404)
  }

  function answerPost(url: URL, body: Json, rawBody: string): Response {
    const path = url.pathname.slice(apiBase.length)
    // Opening a composer asks for the current Session scope. Only the actual send is a write.
    const scope = /^\/sessions\/(.+)\/message-scope$/.exec(path)
    if (scope && known.has(decodeURIComponent(scope[1]))) return json({ sendScope: `demo:${scope[1]}`, serverTime: Date.now() })
    if (path === '/session-list/by-id') {
      const ids: string[] = Array.isArray(body?.ids) ? body.ids : []
      return json({ version: 1, revision: snapshot.revision, results: ids.map(id => snapshot.byId[id] ?? { requestedId: id, resolution: { kind: 'missing' }, session: null }) })
    }
    if (path === '/session-list/descendant-activity') {
      const ids: string[] = Array.isArray(body?.ids) ? body.ids : []
      return json({ version: 1, revision: snapshot.revision, results: ids.map(id => snapshot.activity[id] ?? { sessionId: id, busy: 0 }) })
    }
    if (path === '/session-list/children') {
      const limit = Number(body?.limit) || 5
      const parents: Json[] = Array.isArray(body?.parents) ? body.parents : []
      return json({
        version: 1, revision: snapshot.revision, reset: false,
        children: parents.map(parent => {
          const all = snapshot.children[parent?.parentSessionId] || []
          return { parentSessionId: parent?.parentSessionId, sessions: all.slice(0, limit), total: all.length, nextCursor: all.length > limit ? String(limit) : null }
        }),
      })
    }
    if (path === '/download/sign' || /\/blobs\/[^/]+\/download$/.test(path)) {
      const target = path === '/download/sign'
        ? binaryUrl(`path:${body?.path ?? ''}`)
        : binaryUrl(`api:${path.replace(/^\/sessions\/[^/]+/, '').replace(/\/download$/, '')}`)
      return target ? json({ url: target }) : json({ error: 'File unavailable' }, 404)
    }
    if (path === '/session-sequence' && body) {
      const page = (index: number) => snapshot.post[`/session-sequence page ${index}`]
      const first = page(0)
      // Nothing changes in the demo, so a live request finds no new rows.
      if (first && body.after) return json({ ...first.body, mode: 'incremental', sessions: [], peers: [], events: [], links: [], cursors: {} })
      if (first && !body.before) return json(first.body)
      for (let index = 1; page(index); index++) if (page(index - 1).body.next?.at === body.before?.at) return json(page(index).body)
    }
    const recorded = snapshot.post[`${path} ${rawBody}`]
    if (recorded) return json(recorded.body, recorded.status)
    if (path === '/setup/models/effective') {
      const yaml = typeof body?.yaml === 'string' ? body.yaml : ''
      const outline = inspectModelsYaml(yaml)
      if (!outline.ok) return json({ error: outline.error }, 400)
      const providers: Record<string, Json> = {}
      const models: Json[] = []
      for (const pKey of outline.providerOrder) {
        const raw = outline.providers[pKey]
        providers[pKey] = {
          kind: 'concrete',
          service: raw.service ?? null,
          serviceDeclared: raw.service ?? null,
          providerType: raw.providerType ?? 'openai-completions',
          baseUrl: raw.baseUrl ?? null,
          supports: [],
          requiresKey: false,
          hasKey: Boolean(raw.apiKey),
          keyPlaceholder: false,
          missingSecrets: [],
        }
        for (const modelId of raw.modelIds) {
          models.push({
            key: `${pKey}/${modelId}`,
            providerKey: pKey,
            modelId,
            upstreamModelId: modelId,
            displayName: null,
            match: { step: 'none' },
            fields: {
              contextLimit: { value: raw.contextLimit ?? 200000, source: raw.contextLimit ? 'provider' : 'standard' },
              maxOutput: { value: raw.maxOutput ?? 32000, source: raw.maxOutput ? 'provider' : 'standard' },
              imageInput: { value: true, source: 'standard' },
              audioInput: { value: false, source: 'standard' },
              'effort.allowed': { value: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], source: 'standard' },
              'effort.default': { value: 'high', source: 'standard' },
              pricing: { value: null, source: 'standard' },
              perMessageEffort: { value: Boolean(raw.perMessageEffort), source: raw.perMessageEffort !== undefined ? 'provider' : 'standard' },
              asyncCompact: { value: true, source: 'standard' },
              disallowEmptyResponse: { value: Boolean(raw.disallowEmptyResponse), source: raw.disallowEmptyResponse !== undefined ? 'provider' : 'standard' },
              idleCompactMinutes: { value: 0, source: 'standard' },
            },
            suggestions: [],
            warnings: [],
          })
        }
      }
      return json({
        asOf: '',
        defaultKey: outline.sessionDefaults.default.value,
        providers,
        models,
        redundant: [],
        pricingNotes: [],
        defaultsShadowing: [],
      })
    }
    if (path === '/session-sequence' || path === '/session-list/group-pages') {
      console.warn('[Foxwarm demo] No recorded answer for', path, rawBody)
      return json({ error: 'Not available in the demo.', code: 'DEMO_UNAVAILABLE' }, 404)
    }
    return readOnly()
  }

  function readOnly(): Response {
    showReadOnlyNotice()
    return json({ error: READ_ONLY_MESSAGE, code: 'DEMO_READ_ONLY' }, 403)
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const method = request.method.toUpperCase()
    if (method === 'GET' || method === 'HEAD') {
      const key = binaryKey(url)
      const object = key && snapshot.binary[key] ? binaryUrl(key) : null
      if (object) return fetchOriginal(object)
      if (url.pathname === downloadPath) return json({ error: 'File unavailable' }, 404)
      return answerGet(url)
    }
    if (method === 'POST') {
      const rawBody = await request.text().catch(() => '')
      let body: Json = null
      try { body = rawBody ? JSON.parse(rawBody) : null } catch { body = null }
      return answerPost(url, body, rawBody)
    }
    return readOnly()
  }

  // System › Overview shows the recorded moment as a quiet installation: the recorded Sessions
  // counted by Agent, nothing in flight and no traffic in the last minutes.
  function overviewSnapshot(overviewId: string): Json {
    const agents = new Map<string, number>()
    for (const id of snapshot.sessions) {
      const agent = snapshot.rows[id]?.agent || id.split('/')[0]
      agents.set(agent, (agents.get(agent) || 0) + 1)
    }
    return {
      type: 'overview-snapshot', overviewId, at: Date.now(),
      topology: {
        sessions: { total: snapshot.sessions.length },
        agents: [...agents].map(([agent, sessions]) => ({ agent, sessions })),
        models: { routes: [], providers: [] },
        rules: { available: true, defaultAction: 'allow', rules: 0, agentLayers: 0 },
        nodes: [{ id: 'master', name: 'master', kind: 'main', online: true }],
        mcp: [],
        inputs: { channels: [], webhooks: [], mcpClients: 0, timers: 0 },
      },
      sessions: [], inFlight: { models: [], tools: [], asks: [] }, recent: [], cooldowns: [],
      counters: { windowMinutes: 15, modelRequests: 0, providerErrors: 0, toolCalls: 0, asked: 0, denied: 0, inputs: 0, messages: 0 },
    }
  }

  const fetchOriginal = window.fetch.bind(window)
  return { handle, handlesUrl, resourceUrl, known, snapshot, apiBase, readOnly, overviewSnapshot }
}

export type DemoServer = ReturnType<typeof createDemoServer>
