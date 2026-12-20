// The import endpoints of the administrator Agent transfer API, added to the in-memory backend of
// agentTransferFixture.mjs for WebUI browser tests (docs/code-index/units/agent-transfer.md and
// agent-transfer-import.md). Uploads check each part against its digest; plans and confirmations
// advance one step per `GET` like exports do. Tests steer it through `state`: part failures, a held
// part, a restart outage while applying, and how confirmations are refused or come back.
import { createHash } from 'node:crypto'
import { registryAgent } from './agentTransferFixture.mjs'

const PART = 1_048_576
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
/** Import states that hold the transfer slot; a failed import keeps its upload until Retry, DELETE or expiry. */
const HOLDING = ['receiving', 'validating', 'preview', 'confirmed', 'applying', 'failed']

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
      : agents.some(agent => agent.id === importAs) ? [{ code: 'agent_conflict', name: importAs, error: `Agent '${importAs}' already exists.` }]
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

/** `backend` (from createTransferBackend) with import offered and its endpoints served. */
export function withImport(backend) {
  const { state } = backend
  Object.assign(state, {
    capability: { export: true, import: true, admissions: true },
    parts: [],
    /** Status codes for the next PUTs of given part indexes: `{ [index]: [{ status, code, retryAfter }] }`. */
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
  })
  let sequence = 0
  // Every report row of a plan, for paging; the job carries the first 100.
  const allDetails = new Map()
  const touch = (job, patch) => Object.assign(job, patch, { updatedAt: Date.now() })
  const view = ({ steps: _steps, ...job }) => job
  const listRow = ({ report: _report, partSha256: _parts, missingParts: _missing, steps: _steps, ...row }) => row
  const occupied = () => state.jobs.find(job => job.cleanupPending || (job.operation === 'import' ? HOLDING : ['queued', 'exporting', 'ready']).includes(job.state))
  const json = (response, status, body, headers = {}) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', ...headers })
    response.end(body === undefined ? '' : JSON.stringify(body))
  }
  const refuse = (response, status, code, extra = {}) => json(response, status, { code, error: code, ...extra })

  async function handleImport(request, response, path, body) {
    const url = new URL(request.url, 'http://fixture')
    const parts = path.split('/').slice(3).map(decodeURIComponent)
    const job = parts[0] ? state.jobs.find(entry => entry.id === parts[0]) : null
    // The list and admission see imports holding the slot too.
    if (parts.length === 0 && request.method === 'GET') {
      const offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit') || 20)
      return json(response, 200, { jobs: state.jobs.slice(offset, offset + limit).map(listRow), nextOffset: offset + limit < state.jobs.length ? offset + limit : null, occupiedJobId: occupied()?.id ?? null })
    }
    if (parts.length === 0 && request.method === 'POST') {
      const input = JSON.parse(body.toString() || '{}')
      if (input.operation !== 'import') return occupied() && !state.jobs.some(entry => entry.requestId === input.requestId) && state.capability.admissions ? refuse(response, 409, 'job_occupied') : false
      const repeated = state.jobs.find(entry => entry.requestId === input.requestId)
      if (repeated) return json(response, 202, view(repeated))
      if (!state.capability.admissions) return refuse(response, 503, 'admissions_closed')
      if (occupied()) return refuse(response, 409, 'job_occupied')
      const count = Math.ceil(input.bytes / PART)
      if (!input.bytes || !Array.isArray(input.partSha256) || input.partSha256.length !== count) return refuse(response, 400, 'invalid_request')
      const created = {
        id: `import-${++sequence}`, requestId: input.requestId, attempt: 1, createdAt: Date.now(), updatedAt: Date.now(), retryable: false, cancellable: true, cleanupPending: false,
        operation: 'import', state: 'receiving', bytes: input.bytes, partSha256: input.partSha256, missingParts: [...Array(count).keys()], expiresAt: Date.now() + 24 * 3_600_000,
        progress: { phase: 'uploading', bytes: 0, totalBytes: input.bytes, records: 0 },
      }
      state.jobs.unshift(created)
      return json(response, 202, view(created))
    }
    if (job?.operation !== 'import') return false
    if (parts.length === 1 && request.method === 'GET') {
      if (state.outage > 0 && job.state === 'applying') { state.outage -= 1; return json(response, 503, { error: 'restarting' }, { 'Retry-After': '1' }) }
      if (job.steps?.length) touch(job, job.steps.shift()())
      return json(response, 200, view(job))
    }
    if (parts.length === 1 && request.method === 'DELETE') {
      if (['confirmed', 'applying', 'complete'].includes(job.state)) return refuse(response, 409, 'invalid_state')
      // As the server: an expired import has already released its upload; a failed one releases it now.
      if (job.state === 'expired') return json(response, 202, view(job))
      allDetails.delete(job.id)
      touch(job, { state: 'cancelled', cancellable: false, retryable: false, steps: [], report: null, missingParts: null, partSha256: null })
      return json(response, 202, view(job))
    }
    if (parts[1] === 'retry' && request.method === 'POST') {
      const { attempt } = JSON.parse(body.toString() || '{}')
      if (attempt !== job.attempt) return attempt === job.attempt - 1 ? json(response, 202, view(job)) : refuse(response, 409, 'request_conflict')
      if (!job.retryable) return refuse(response, 409, 'invalid_state')
      // The kept upload is checked again under the last name; the result needs a new confirmation.
      const planned = importReport(job.importAs || undefined, state.agents)
      const revision = `rev-${++sequence}`
      touch(job, { attempt: job.attempt + 1, state: 'validating', retryable: false, cancellable: true, error: null, planRevision: null, report: null, progress: { phase: 'checking', bytes: 0, totalBytes: job.bytes, records: 0 } })
      allDetails.set(job.id, planned.all)
      job.steps = [() => ({ state: 'preview', planRevision: planned.report.conflictCount ? null : revision, report: planned.report, progress: { phase: 'preview', bytes: job.bytes, totalBytes: job.bytes, records: 0 } })]
      return json(response, 202, view(job))
    }
    if (parts[1] === 'parts' && request.method === 'PUT') {
      const index = Number(parts[2])
      state.parts.push({ job: job.id, index, bytes: body.length })
      const failure = state.failParts[index]?.shift()
      if (failure) return json(response, failure.status, { code: failure.code || 'unavailable', error: 'unavailable' }, failure.retryAfter !== undefined ? { 'Retry-After': String(failure.retryAfter) } : {})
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
      touch(job, { state: 'validating', missingParts: null, agent: 'main', importAs: importAs || null, planRevision: null, report: null, error: null, progress: { phase: importAs ? 'planning' : 'checking', bytes: 0, totalBytes: job.bytes, records: 0 } })
      allDetails.set(job.id, planned.all)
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
          allDetails.delete(job.id)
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
      const items = allDetails.get(job.id) || job.report?.details || []
      return json(response, 200, { items: items.slice(offset, offset + limit), nextOffset: offset + limit < items.length ? offset + limit : null, total: items.length })
    }
    return false
  }

  const handle = backend.handle
  return {
    ...backend,
    async handle(request, response, path, body) {
      if (!path.startsWith('/api/agent-transfers') || state.forbidden || !state.capability) return handle(request, response, path, body)
      state.requests.push({ method: request.method, path, body: body.length < 65536 ? body.toString() : `<${body.length} bytes>` })
      const handled = await handleImport(request, response, path, body)
      if (handled !== false) return handled
      // The export endpoints record their own requests.
      state.requests.pop()
      return handle(request, response, path, body)
    },
    releasePart() { state.heldPart?.(); state.heldPart = null },
    /** The plan's full report rows, for an import seeded straight into `preview`. */
    setAllDetails(id, items) { allDetails.set(id, items) },
    importReport,
  }
}
