// An in-memory backend for the administrator Agent transfer API (docs/code-index/units/
// agent-transfer.md#administrator-http-contract), for WebUI browser tests. Each `GET` of a working
// job advances it one step, so a page that polls sees every state in order. Tests steer it through
// `state`: the capability, a forbidden principal, part failures, held parts and a restart outage.
import { createHash } from 'node:crypto'

const PART = 1_048_576
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** A deterministic export file of `size` bytes. */
export function exportBytes(size = 300 * 1024) {
  const bytes = Buffer.alloc(size)
  Buffer.from('FWAGENT\n').copy(bytes)
  for (let index = 8; index < size; index += 1) bytes[index] = (index * 31 + 7) & 0xff
  return bytes
}

export function registryAgent(id, extra = {}) {
  return {
    id, displayName: null, description: null, inherit: null, inheritanceChain: [id], createdBy: null, creatorChain: [id], rules: [], ruleCount: 0,
    inheritable: true, restricted: false, isolationMigration: null, startingNode: 'master', defaultNode: null, defaultCwd: null,
    sessionCount: 3, activeSessionCount: 0, queuedSessionCount: 0, lastActivity: Date.now() - 3_600_000, memoryRoot: `agents/${id}/memory`,
    memoryFileCount: 1, memoryLastModified: null, frozenForTransfer: false, ...extra,
  }
}

const exportReport = (agent) => ({
  inventory: [
    { kind: 'member', count: 12, jsonBytes: 40_000, payloadBytes: 0 },
    { kind: 'message', count: 3_480, jsonBytes: 2_400_000, payloadBytes: 0 },
    { kind: 'task', count: 7, jsonBytes: 4_000, payloadBytes: 0 },
    { kind: 'timer', count: 2, jsonBytes: 800, payloadBytes: 0 },
    { kind: 'file', count: 41, jsonBytes: 6_000, payloadBytes: 180_000 },
    { kind: 'media', count: 18, jsonBytes: 3_000, payloadBytes: 2_200_000 },
  ],
  excludedStores: ['secrets', 'credentials', 'configuration', 'bindings', 'devices', 'accounting', 'indexes'],
  totals: { secret: 2, droppedIdentity: 1, model: 1 },
  details: [
    { kind: 'secret', name: 'OPENAI_API_KEY' }, { kind: 'secret', name: 'GITHUB_TOKEN' },
    { kind: 'droppedIdentity', name: 'main/weekly-notes', targetSessionId: `${agent}/weekly-notes` },
    { kind: 'model', name: 'openai/gpt-6' },
  ],
  detailCount: 4, conflicts: [], conflictCount: 0, sourceAgent: agent, requiresName: false, renamed: false,
})

/** The import preview for the uploaded `main` Agent under `importAs`, against the destination's Agents. */
function importReport(importAs, agents) {
  const details = [
    { kind: 'secret', name: 'OPENAI_API_KEY' },
    { kind: 'droppedIdentity', name: 'helper/inbox', targetSessionId: `${importAs || 'main'}/inbox` },
    { kind: 'inherit', name: 'shared' },
    { kind: 'channel', name: 'telegram' },
    { kind: 'modelFallback', name: 'local/qwen → default' },
    { kind: 'futureKind', name: 'something new' },
  ]
  for (let index = 0; details.length < 100; index += 1) details.push({ kind: 'remap', name: `main/topic-${index}`, targetSessionId: `${importAs || 'main'}/topic-${index}` })
  const all = [...details]
  for (let index = 94; all.length < 130; index += 1) all.push({ kind: 'remap', name: `main/topic-${index}`, targetSessionId: `${importAs || 'main'}/topic-${index}` })
  const conflicts = !importAs ? [{ code: 'name_required', error: 'The main Agent needs a new name.' }]
    : !/^[A-Za-z0-9_-]{1,128}$/.test(importAs) ? [{ code: 'invalid_agent', name: importAs, error: 'Invalid Agent name.' }]
      : agents.some(agent => agent.id === importAs) ? [{ code: 'agent_conflict', name: importAs, error: `Agent '${importAs}' already exists.` }, { code: 'session_conflict', name: `${importAs}/inbox`, error: 'Session exists.' }]
        : []
  return {
    report: {
      inventory: [
        { kind: 'member', count: 29, jsonBytes: 90_000, payloadBytes: 0 },
        { kind: 'message', count: 39_674, jsonBytes: 16_000_000, payloadBytes: 0 },
        { kind: 'task', count: 14, jsonBytes: 8_000, payloadBytes: 0 },
        { kind: 'timer', count: 3, jsonBytes: 900, payloadBytes: 0 },
        { kind: 'file', count: 120, jsonBytes: 12_000, payloadBytes: 900_000 },
        { kind: 'media', count: 434, jsonBytes: 40_000, payloadBytes: 3_000_000 },
      ],
      excludedStores: ['secrets', 'credentials', 'configuration', 'access', 'bindings', 'devices', 'workspaces', 'artifacts', 'execution', 'reviews', 'accounting', 'journal', 'diagnostics', 'indexes', 'futureStore'],
      totals: { secret: 1, droppedIdentity: 1, inherit: 1, channel: 1, modelFallback: 1, futureKind: 1, remap: 124 },
      details: details.slice(0, 100), detailCount: all.length, conflicts, conflictCount: conflicts.length,
      sourceAgent: 'main', sourceDisplayName: 'Research desk', importAs: importAs || null, requiresName: !importAs, renamed: !!importAs,
      review: { memory: ['memory/MEMORY.md', 'memory/SOUL.md'], skills: ['deploy-site', 'weekly-report'], memoryCount: 2, skillCount: 2, localRules: 3 },
    },
    all,
  }
}

export function createTransferBackend() {
  const state = {
    capability: { export: true, import: true, admissions: true },
    forbidden: false,
    agents: [registryAgent('main'), registryAgent('research', { displayName: 'Research desk' }), registryAgent('worker'), registryAgent('archive', { frozenForTransfer: true })],
    jobs: [],
    requests: [],
    parts: [],
    /** Status codes for the next PUTs of given part indexes: `{ [index]: [{ status, retryAfter }] }`. */
    failParts: {},
    /** A part index whose PUT is held until `releasePart()`. */
    holdPart: null,
    heldPart: null,
    /** GETs of a job that answer 503 while it applies, as during the tenant restart. */
    outage: 0,
    /** Confirmations refused with 429 `capacity` before one is accepted. */
    commitCapacity: 0,
    /** Errors with which accepted confirmations come back to the preview, one per confirmation, e.g. `{ code: 'busy', sessionIds }`. */
    commitReturns: [],
    /** Session IDs with which the next confirmation is refused as busy (409), the preview kept. */
    commitBusy: null,
    content: exportBytes(),
  }
  let sequence = 0
  const occupiedJob = () => state.jobs.find(job => job.cleanupPending || ['queued', 'exporting', 'ready', 'receiving', 'validating', 'preview', 'confirmed', 'applying'].includes(job.state))
  const touch = (job, patch) => Object.assign(job, patch, { updatedAt: Date.now() })
  const listRow = ({ report: _report, partSha256: _parts, missingParts: _missing, steps: _steps, allDetails: _all, ...row }) => row
  const view = ({ steps: _steps, allDetails: _all, ...job }) => job
  const agentById = id => state.agents.find(agent => agent.id === id)

  function step(job) {
    if (job.steps?.length) touch(job, job.steps.shift()())
  }

  function exportSteps(job) {
    const agent = agentById(job.agent)
    const fail = job.agent === 'worker' && job.attempt === 1
    return [
      () => ({ state: 'exporting', progress: { phase: 'settling', bytes: 0, records: 0 } }),
      () => ({ state: 'exporting', progress: { phase: 'writing', bytes: 120 * 1024, totalBytes: state.content.length, records: 1_800 } }),
      () => fail
        ? { ...(job.mode === 'backup' ? (agent.frozenForTransfer = false, {}) : {}), state: 'failed', retryable: true, cancellable: false, progress: { phase: 'failed', bytes: 0, records: 0 }, error: { code: 'busy', error: 'Sessions are busy.', sessionIds: ['worker/nightly-build', 'worker/triage'] } }
        : { state: 'exporting', progress: { phase: 'verifying', bytes: state.content.length, totalBytes: state.content.length, records: 3_520 } },
      ...(fail ? [] : [() => {
        if (job.mode === 'backup') agent.frozenForTransfer = false
        return { state: 'ready', cancellable: false, bytes: state.content.length, sha256: sha256(state.content), expiresAt: Date.now() + 24 * 3_600_000, progress: { phase: 'ready', bytes: state.content.length, totalBytes: state.content.length, records: 3_520 }, report: exportReport(job.agent) }
      }]),
    ]
  }

  function json(response, status, body, headers = {}) {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', ...headers })
    response.end(body === undefined ? '' : JSON.stringify(body))
  }
  const refuse = (response, status, code, extra = {}) => json(response, status, { code, error: code, ...extra })

  async function handle(request, response, path, body) {
    const url = new URL(request.url, 'http://fixture')
    if (path.startsWith('/api/agent-transfers') || path.startsWith('/api/agents')) state.requests.push({ method: request.method, path, body: body.length < 65536 ? body.toString() : `<${body.length} bytes>` })
    if (path === '/api/agents' && request.method === 'GET') return json(response, 200, { agents: state.agents, prompt: { agentFiles: false, installation: null } })
    const unfreeze = /^\/api\/agents\/([^/]+)\/unfreeze$/.exec(path)
    if (unfreeze && request.method === 'POST') {
      if (state.forbidden) return refuse(response, 403, 'forbidden')
      const agent = agentById(decodeURIComponent(unfreeze[1]))
      if (!agent) return refuse(response, 404, 'not_found')
      agent.frozenForTransfer = false
      return json(response, 200, { agent: agent.id, frozenForTransfer: false })
    }
    if (!path.startsWith('/api/agent-transfers')) return false
    if (state.forbidden) return refuse(response, 403, 'forbidden')
    if (!state.capability) return refuse(response, 404, 'not_found')
    const parts = path.split('/').slice(3).map(decodeURIComponent)
    const job = parts[0] ? state.jobs.find(entry => entry.id === parts[0]) : null
    if (parts[0] && !job) return refuse(response, 404, 'not_found')

    if (parts.length === 0 && request.method === 'GET') {
      const offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit') || 20)
      const page = state.jobs.slice(offset, offset + limit)
      return json(response, 200, { jobs: page.map(listRow), nextOffset: offset + limit < state.jobs.length ? offset + limit : null, occupiedJobId: occupiedJob()?.id ?? null })
    }
    if (parts.length === 0 && request.method === 'POST') {
      const input = JSON.parse(body.toString() || '{}')
      const repeated = state.jobs.find(entry => entry.requestId === input.requestId)
      if (repeated) return json(response, 202, view(repeated))
      if (!state.capability.admissions) return refuse(response, 503, 'admissions_closed')
      if (occupiedJob()) return refuse(response, 409, 'job_occupied')
      const base = { id: `job-${++sequence}`, requestId: input.requestId, attempt: 1, createdAt: Date.now(), updatedAt: Date.now(), retryable: false, cancellable: true, cleanupPending: false }
      if (input.operation === 'export') {
        const agent = agentById(input.agent)
        if (!agent) return refuse(response, 400, 'invalid_agent')
        if (input.mode === 'backup' && agent.frozenForTransfer) return refuse(response, 409, 'agent_frozen')
        if (input.agent === 'main') return refuse(response, 409, 'busy', { sessionIds: ['main/inbox'] })
        agent.frozenForTransfer = true
        const created = { ...base, operation: 'export', agent: agent.id, mode: input.mode, state: 'queued', progress: { phase: 'preflight', bytes: 0, records: 0 } }
        created.steps = exportSteps(created)
        state.jobs.unshift(created)
        return json(response, 202, view(created))
      }
      const count = Math.ceil(input.bytes / PART)
      if (!input.bytes || !Array.isArray(input.partSha256) || input.partSha256.length !== count) return refuse(response, 400, 'invalid_request')
      const created = { ...base, operation: 'import', state: 'receiving', bytes: input.bytes, partSha256: input.partSha256, missingParts: [...Array(count).keys()], expiresAt: Date.now() + 24 * 3_600_000, progress: { phase: 'uploading', bytes: 0, totalBytes: input.bytes, records: 0 } }
      state.jobs.unshift(created)
      return json(response, 202, view(created))
    }
    if (parts.length === 1 && request.method === 'GET') {
      if (state.outage > 0 && job.state === 'applying') { state.outage -= 1; return json(response, 503, { error: 'restarting' }, { 'Retry-After': '1' }) }
      step(job)
      return json(response, 200, view(job))
    }
    if (parts.length === 1 && request.method === 'DELETE') {
      if (['confirmed', 'applying', 'complete'].includes(job.state)) return refuse(response, 409, 'invalid_state')
      if (job.operation === 'export' && job.mode === 'backup' && ['queued', 'exporting'].includes(job.state)) agentById(job.agent).frozenForTransfer = false
      touch(job, { state: job.state === 'expired' || job.state === 'failed' ? job.state : 'cancelled', cancellable: false, retryable: false, steps: [], report: null, missingParts: null })
      return json(response, 202, view(job))
    }
    if (parts[1] === 'retry' && request.method === 'POST') {
      const { attempt } = JSON.parse(body.toString() || '{}')
      if (attempt !== job.attempt) return attempt === job.attempt - 1 ? json(response, 202, view(job)) : refuse(response, 409, 'request_conflict')
      if (!job.retryable) return refuse(response, 409, 'invalid_state')
      touch(job, { attempt: job.attempt + 1, state: 'queued', retryable: false, cancellable: true, error: null, progress: { phase: 'preflight', bytes: 0, records: 0 } })
      agentById(job.agent).frozenForTransfer = true
      job.steps = exportSteps(job)
      return json(response, 202, view(job))
    }
    if (parts[1] === 'parts' && request.method === 'PUT') {
      const index = Number(parts[2])
      state.parts.push({ job: job.id, index, bytes: body.length })
      const failures = state.failParts[index]
      if (failures?.length) {
        const failure = failures.shift()
        return json(response, failure.status, { code: failure.code || 'unavailable', error: 'unavailable' }, failure.retryAfter !== undefined ? { 'Retry-After': String(failure.retryAfter) } : {})
      }
      if (state.holdPart === index) {
        state.holdPart = null
        await new Promise(resolve => { state.heldPart = resolve })
      }
      if (job.state !== 'receiving') return refuse(response, 409, 'invalid_state')
      const expected = Math.min(PART, job.bytes - index * PART)
      if (body.length !== expected || sha256(body) !== job.partSha256[index]) return refuse(response, 409, 'part_conflict')
      touch(job, { missingParts: job.missingParts.filter(missing => missing !== index) })
      job.progress = { phase: 'uploading', bytes: job.bytes - job.missingParts.length * PART, totalBytes: job.bytes, records: 0 }
      response.writeHead(204); response.end(); return
    }
    if (parts[1] === 'plan' && request.method === 'POST') {
      const { importAs } = JSON.parse(body.toString() || '{}')
      if (job.state === 'receiving' && job.missingParts.length) return refuse(response, 409, 'missing_parts')
      if (!['receiving', 'preview'].includes(job.state)) return refuse(response, 409, 'invalid_state')
      const planned = importReport(importAs, state.agents)
      const revision = `rev-${++sequence}`
      touch(job, { state: 'validating', missingParts: null, agent: 'main', importAs: importAs || null, planRevision: null, report: null, progress: { phase: importAs ? 'planning' : 'checking', bytes: 0, totalBytes: job.bytes, records: 0 } })
      job.allDetails = planned.all
      job.steps = [() => ({ state: 'preview', planRevision: planned.report.conflictCount ? null : revision, report: planned.report, progress: { phase: 'preview', bytes: job.bytes, totalBytes: job.bytes, records: 0 } })]
      return json(response, 202, view(job))
    }
    if (parts[1] === 'commit' && request.method === 'POST') {
      const input = JSON.parse(body.toString() || '{}')
      if (job.commitRequestId === input.requestId) return json(response, 202, view(job))
      if (job.state !== 'preview') return refuse(response, 409, 'invalid_state')
      if (input.planRevision !== job.planRevision || input.reviewed !== true) return refuse(response, 409, 'stale_plan')
      if ('displayName' in input && (typeof input.displayName !== 'string' || /[\r\n]/.test(input.displayName))) return refuse(response, 400, 'invalid_display_name')
      // Absent keeps the package's display name; blank clears it.
      const displayName = 'displayName' in input ? input.displayName.trim() || null : job.report.sourceDisplayName || null
      if (job.report.conflictCount) return refuse(response, 409, 'plan_blocked')
      // Busy: the preview stays as it is and the same confirmation can be sent again.
      if (state.commitCapacity > 0) { state.commitCapacity -= 1; return json(response, 429, { code: 'capacity', error: 'capacity' }, { 'Retry-After': '5' }) }
      if (state.commitBusy) { const sessionIds = state.commitBusy; state.commitBusy = null; return refuse(response, 409, 'busy', { sessionIds }) }
      job.commitRequestId = input.requestId
      const name = job.importAs
      // Files are prepared while Foxwarm keeps serving; the restart comes with applying.
      touch(job, { state: 'confirmed', cancellable: false, error: null, progress: { phase: 'preparing', bytes: 0, records: 0 } })
      const returned = state.commitReturns.shift()
      // Work here that doesn't settle sends the import back to a fresh preview that needs a new review.
      if (returned) job.steps = [
        () => ({ state: 'confirmed', progress: { phase: 'settling', bytes: 0, records: 0 } }),
        () => ({ state: 'preview', cancellable: true, planRevision: `${job.planRevision}-again`, error: { error: returned.code, ...returned }, progress: { phase: 'preview', bytes: job.bytes, totalBytes: job.bytes, records: 0 } }),
      ]
      else job.steps = [
        () => ({ state: 'applying', progress: { phase: 'publishing', bytes: 0, records: 21_000 } }),
        () => {
          state.agents.push(registryAgent(name, { displayName }))
          // The completed receipt keeps the inventory, totals and the secret names only.
          const secrets = job.report.details.filter(detail => detail.kind === 'secret')
          const report = { inventory: job.report.inventory, totals: job.report.totals, details: secrets, detailCount: secrets.length }
          return { state: 'complete', report, progress: { phase: 'complete', bytes: 0, records: 39_674 } }
        },
      ]
      return json(response, 202, view(job))
    }
    if (parts[1] === 'report' && request.method === 'GET') {
      const offset = Number(url.searchParams.get('offset') || 0), limit = Math.min(100, Number(url.searchParams.get('limit') || 100))
      const items = job.allDetails || job.report?.details || []
      return json(response, 200, { items: items.slice(offset, offset + limit), nextOffset: offset + limit < items.length ? offset + limit : null, total: items.length })
    }
    if (parts[1] === 'content' && (request.method === 'GET' || request.method === 'HEAD')) {
      if (job.state !== 'ready') return refuse(response, 410, 'expired')
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream', 'Content-Length': String(state.content.length), 'Accept-Ranges': 'bytes', ETag: `"${job.sha256}"`,
        'Content-Disposition': `attachment; filename="${job.agent}.fwagent"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store, no-transform',
      })
      response.end(request.method === 'HEAD' ? undefined : state.content)
      return
    }
    return refuse(response, 404, 'not_found')
  }

  return {
    state,
    handle,
    releasePart() { state.heldPart?.(); state.heldPart = null },
    /** Adds a job in a given state, newest first, for states a test only needs to show. */
    seed(patch) {
      const job = { id: `job-${++sequence}`, requestId: `seed-${sequence}`, attempt: 1, createdAt: Date.now() - 60_000, updatedAt: Date.now(), retryable: false, cancellable: false, cleanupPending: false, progress: { phase: 'preflight', bytes: 0, records: 0 }, ...patch }
      state.jobs.unshift(job)
      return job
    },
    /** Moves a job to a state directly, for states a test only needs to show. */
    set(id, patch) { const job = state.jobs.find(entry => entry.id === id); touch(job, patch); return job },
  }
}
