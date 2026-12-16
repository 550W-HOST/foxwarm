// An in-memory backend for the administrator Agent transfer API (docs/code-index/units/
// agent-transfer.md#administrator-http-contract), for WebUI browser tests. Each `GET` of a working
// job advances it one step, so a page that polls sees every state in order. Tests steer it through
// `state`: the capability and a forbidden principal.
import { createHash } from 'node:crypto'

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
  detailCount: 4, sourceAgent: agent,
})

export function createTransferBackend() {
  const state = {
    capability: { export: true, import: false, admissions: true },
    forbidden: false,
    agents: [registryAgent('main'), registryAgent('research', { displayName: 'Research desk' }), registryAgent('worker'), registryAgent('archive', { frozenForTransfer: true })],
    jobs: [],
    requests: [],
    content: exportBytes(),
  }
  let sequence = 0
  const occupiedJob = () => state.jobs.find(job => job.cleanupPending || ['queued', 'exporting', 'ready'].includes(job.state))
  const touch = (job, patch) => Object.assign(job, patch, { updatedAt: Date.now() })
  const listRow = ({ report: _report, steps: _steps, ...row }) => row
  const view = ({ steps: _steps, ...job }) => job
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
      if (input.operation !== 'export') return refuse(response, 400, 'invalid_request')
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
    if (parts.length === 1 && request.method === 'GET') {
      step(job)
      return json(response, 200, view(job))
    }
    if (parts.length === 1 && request.method === 'DELETE') {
      // As the server: a failed or expired attempt has nothing left to cancel and stays retryable.
      if (job.state === 'expired' || job.state === 'failed') return json(response, 202, view(job))
      if (job.mode === 'backup' && ['queued', 'exporting'].includes(job.state)) agentById(job.agent).frozenForTransfer = false
      touch(job, { state: 'cancelled', cancellable: false, retryable: false, steps: [], report: null })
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
    if (parts[1] === 'report' && request.method === 'GET') {
      const offset = Number(url.searchParams.get('offset') || 0), limit = Math.min(100, Number(url.searchParams.get('limit') || 100))
      const items = job.report?.details || []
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
    /** Adds a job in a given state, newest first, for states a test only needs to show. */
    seed(patch) {
      // The server offers a retry for every failed or expired attempt whose cleanup is done.
      const retryable = (patch.state === 'failed' || patch.state === 'expired') && !patch.cleanupPending
      const job = { id: `job-${++sequence}`, requestId: `seed-${sequence}`, attempt: 1, createdAt: Date.now() - 60_000, updatedAt: Date.now(), retryable, cancellable: false, cleanupPending: false, progress: { phase: 'preflight', bytes: 0, records: 0 }, ...patch }
      state.jobs.unshift(job)
      return job
    },
    /** Moves a job to a state directly, for states a test only needs to show. */
    set(id, patch) { const job = state.jobs.find(entry => entry.id === id); touch(job, patch); return job },
  }
}
