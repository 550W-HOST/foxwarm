// The hosted failover drills. Each drill runs against an environment (env-process.mjs or
// env-compose.mjs) that provides the same operations on local processes or on the Compose
// stack's containers, and states the existing contract it checks.
import { until, sleep, getJson, apiClient, probe, log, assert, tenantRequest } from './util.mjs'

const TTL_MS = 30000 // U17: lease TTL 30 s, renew every 5 s, self-fence 20 s after the last renewal start

// ---- shared steps -------------------------------------------------------------------------

export function mock(env) {
  const post = (path, body) =>
    fetch(env.mockUrl + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return {
    script: (key, rounds) => post('/__drill/script', { key, rounds }),
    release: key => post('/__drill/release', { key }),
    requests: async key => (await getJson(env.mockUrl + '/__drill/requests')).filter(row => row.turn && row.key === key),
  }
}

export async function startTenantPool(env) {
  // Fixture tenant: the front matches the host of the owned proxy, just as the deployment
  // matches a hostname provisioned by the operator.
  await env.sql(`WITH t AS (INSERT INTO tenants(name) VALUES ('${env.tenant}') RETURNING tenant_id)
    INSERT INTO tenant_leases(tenant_id) SELECT tenant_id FROM t;
    INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'127.0.0.1','primary' FROM tenants WHERE name='${env.tenant}'`)
  await env.start(env.slots[0])
  await env.start(env.slots[1])
  await waitEntry(env)
  await until(async () => (await fetch(env.publicUrl + '/api/sessions')).status === 401, 'initial demand activates the tenant')
  return await waitOwner(env)
}

/** Health status of every running replica slot (null entries dropped). */
export async function statuses(env, slots = env.slots) {
  const list = []
  for (const slot of slots) {
    if (!env.running(slot)) continue
    const status = await env.status(slot)
    if (status) list.push({ slot, ...status })
  }
  return list
}

export async function lease(env, tenant = env.tenant) {
  const [row] = await env.sql(
    `SELECT l.owner_replica, l.epoch, l.state, round(extract(epoch FROM l.expires_at) * 1000), round(extract(epoch FROM l.acquired_at) * 1000)` +
      ` FROM tenant_leases l JOIN tenants t USING (tenant_id) WHERE t.name = '${tenant}'`
  )
  return { owner: row[0], epoch: Number(row[1]), state: row[2], expiresAt: Number(row[3]), acquiredAt: Number(row[4]) }
}

/** Waits for exactly one ready owner above `minEpoch`; returns its slot and status. */
export async function waitOwner(env, { minEpoch = 0, timeout = 120000, slots = env.slots } = {}) {
  return await until(
    async () => {
      const current = await lease(env)
      if (current.state !== 'active' || current.epoch <= minEpoch || current.expiresAt <= Date.now()) return null
      const owner = (await statuses(env, slots)).find(row => row.replica === current.owner && row.ready && row.tenants > 0)
      return owner && { ...owner, epoch: current.epoch }
    },
    `one ready owner above epoch ${minEpoch}`,
    timeout,
    250
  )
}

/**
 * Samples every running replica's role while drills run. Two replicas reporting `owner` at the
 * same time, or a lease epoch that goes down, is a violation (D-hosted-lease: one owner at a time).
 */
export function ownershipMonitor(env) {
  const violations = []
  let stopped = false
  let samples = 0
  let previous = null
  const loop = (async () => {
    while (!stopped) {
      const current = await lease(env).catch(() => null)
      if (current) {
        if (previous && (current.epoch < previous.epoch || (current.state === 'active' && previous.state === 'active' &&
            current.epoch === previous.epoch && current.owner !== previous.owner))) violations.push({ previous, current })
        previous = current
        samples++
      }
      await sleep(200)
    }
  })()
  return {
    violations,
    get samples() {
      return samples
    },
    async stop() {
      stopped = true
      await loop
    },
  }
}

/** Samples the public entry every 250 ms: an authenticated request through the round-robin proxy. */
export function serviceMonitor(api) {
  const samples = []
  let stopped = false
  const loop = (async () => {
    while (!stopped) {
      const at = Date.now()
      // A request may wait at a standby for the next owner during a handover, so the timeout is
      // generous; the latency is reported.
      const result = await probe(api.base + '/api/sessions', api.token, 20000)
      samples.push({ at, ms: Date.now() - at, ...result })
      await sleep(250)
    }
  })()
  return {
    samples,
    async stop() {
      stopped = true
      await loop
      let gap = 0, start = null
      for (const sample of samples) {
        if (!sample.ok && start === null) start = sample.at
        if (sample.ok && start !== null) {
          gap = Math.max(gap, sample.at - start)
          start = null
        }
      }
      if (start !== null) gap = Math.max(gap, Date.now() - start)
      const failures = {}
      for (const sample of samples.filter(item => !item.ok)) {
        const reason = sample.error || 'HTTP ' + sample.status
        failures[reason] = (failures[reason] || 0) + 1
      }
      if (process.env.FOXWARM_DRILL_TRACE) console.log(JSON.stringify(samples))
      const slowestMs = Math.max(0, ...samples.map(sample => sample.ms))
      return { requests: samples.length, failed: samples.filter(sample => !sample.ok).length, failures, longestGapMs: gap, slowestMs }
    },
  }
}

/**
 * New connections to the entry every `everyMs`, each sent without waiting for the previous one,
 * so requests start throughout a handover and not only after a held one returns.
 */
export function burst(api, everyMs = 100) {
  const pending = []
  const timer = setInterval(() => {
    const at = Date.now()
    pending.push(probe(api.base + '/api/sessions', api.token, 20000).then(result => ({ at, ms: Date.now() - at, ...result })))
  }, everyMs)
  return {
    async stop() {
      clearInterval(timer)
      return await Promise.all(pending)
    },
  }
}

/**
 * Waits until the public entry answers several requests in a row: a proxy in front of the
 * replicas takes them into rotation only after their first passing health check.
 */
export async function waitEntry(env, timeout = 60000) {
  let streak = 0
  await until(async () => {
    const result = await probe(env.publicUrl + '/', '')
    streak = result.status ? streak + 1 : 0
    return streak >= 4
  }, 'the public entry answers', timeout, 250)
}

/** Logs in through the public entry with the token `foxwarm hosted token` prints. */
export async function login(env) {
  await waitEntry(env)
  const result = await env.token()
  assert(result.code === 0, `hosted token exits 0, not ${result.code}: ${result.stderr}`)
  const token = result.stdout.trim()
  assert(/^[0-9a-f]{64}$/.test(token), 'hosted token prints the sign-in token')
  const auth = await fetch(env.publicUrl + '/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  assert(auth.status === 200, `POST /api/auth with the token answers 200, not ${auth.status}`)
  const wrong = await fetch(env.publicUrl + '/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: '0'.repeat(64) }),
  })
  assert(wrong.status === 401, 'a wrong token is refused')
  return { token, api: apiClient(env.publicUrl, token) }
}

export async function installModels(api, baseUrl) {
  const yaml = `default: drill/wire\nproviders:\n  drill:\n    providerType: openai-responses\n    baseUrl: ${baseUrl}\n    models: [wire]\n`
  const saved = await api.post('/api/setup/models', { yaml })
  assert(saved.status === 200 && saved.body?.success, 'Setup saves the models document: ' + JSON.stringify(saved.body))
  return saved.body.firstSessionId
}

export async function history(api, id) {
  const result = await api.get(`/api/sessions/${encodeURIComponent(id)}/history`)
  return result.status === 200 ? result.body : null
}

const parts = message => message.parts || []
const resumeEvents = state =>
  state.messages.filter(message => parts(message).some(part => part.system?.includes('type="session-resumed"'))).length
const byClient = (state, clientMessageId) =>
  state.messages.filter(message => message.__meta?.clientMessageId === clientMessageId)
export const texts = state => state.messages.flatMap(message => parts(message).map(part => part.text || '')).filter(Boolean)

async function startTurn(env, api, key, rounds) {
  const model = mock(env)
  await model.script(key, rounds)
  const id = 'drill-' + key
  const created = await api.post('/api/sessions', { agentId: 'main', sessionId: id })
  assert(created.status === 200, 'Session created: ' + JSON.stringify(created.body))
  const sent = await api.post(`/api/sessions/${id}/message`, { text: `DRILL:${key} Answer once this turn reaches the model.`, clientMessageId: key + '-1' })
  assert(sent.status === 202, 'message accepted')
  await until(async () => (await model.requests(key)).length > 0, `the ${key} turn reaches the model`, 60000)
  return id
}

/** After takeover: the interrupted turn continues as after a file-mode restart. */
async function checkRestartRecovery(env, api, id, key) {
  const model = mock(env)
  // D-session-restart-recovery: the new owner's admission clears busy, queues one
  // `session-resumed` event, and ordinary processing reassesses the turn: a new model request
  // carrying the event, with the user's message once.
  const resumed = await until(
    async () => (await model.requests(key)).find(row => row.round >= 1 && row.answered),
    `the resumed ${key} turn reaches the model on the new owner`,
    90000
  )
  const state = await until(
    async () => {
      const value = await history(api, id)
      return value && !value.session.busy && texts(value).includes(`FINAL:${key}:${resumed.round}`) ? value : null
    },
    `Session ${id} is idle with the resumed answer`,
    60000
  )
  assert(resumed.resumed, 'the resumed request carries the session-resumed event')
  assert(resumed.userMessages === 1, `the resumed request has the user's message once, not ${resumed.userMessages}`)
  assert(byClient(state, key + '-1').length === 1, "the user's message is in history once")
  assert(resumeEvents(state) === 1, `one session-resumed event, not ${resumeEvents(state)}`)
  assert(!texts(state).includes(`FINAL:${key}:0`), 'the interrupted request was never answered into history')
  return { state, resumed }
}

// ---- drills -------------------------------------------------------------------------------

/**
 * Smoke: log in and run a turn against the mock model; kill the active replica mid-turn; the
 * standby takes over and the Session continues the way a file-mode Main restart continues an
 * interrupted turn (persistence-and-recovery "Restart resumes recorded work",
 * D-session-restart-recovery).
 */
export async function smoke(env, context) {
  const { api } = context
  const model = mock(env)
  await model.script('hello', [])
  await api.post('/api/sessions', { agentId: 'main', sessionId: 'drill-hello' })
  await api.post('/api/sessions/drill-hello/message', { text: 'DRILL:hello One turn.', clientMessageId: 'hello-1' })
  await until(async () => {
    const value = await history(api, 'drill-hello')
    return value && !value.session.busy && texts(value).includes('FINAL:hello:0')
  }, 'the first turn completes', 60000)
  log('smoke: login and a mock-model turn through the round-robin entry: ok')

  const id = await startTurn(env, api, 'smoke', [{ hold: true }])
  const before = await lease(env)
  const owner = await waitOwner(env)
  const killedAt = Date.now()
  await env.kill(owner.slot)
  log(`smoke: killed owner ${owner.replica} (${owner.slot}) mid-turn at epoch ${before.epoch}`)
  // The orchestrator restarts the killed replica; it comes back as a standby.
  await env.start(owner.slot)
  const next = await waitOwner(env, { minEpoch: before.epoch, timeout: TTL_MS + 90000 })
  const after = await lease(env)
  log(`smoke: ${next.replica} (${next.slot}) owns epoch ${after.epoch}, acquired ${after.acquiredAt - killedAt} ms after the kill`)
  assert(after.acquiredAt >= before.expiresAt - 50, "the takeover waited for the killed owner's lease to expire")
  const first = (await model.requests('smoke'))[0]
  assert(!first.answered, 'the interrupted request ended without an answer')
  const { resumed } = await checkRestartRecovery(env, api, id, 'smoke')
  log(`smoke: the Session continued on the new owner: resumed request round ${resumed.round}, one resume event, answer committed`)
  return { killedEpoch: before.epoch, takeoverEpoch: after.epoch, takeoverAfterKillMs: after.acquiredAt - killedAt }
}

/**
 * Partition: the owner is cut off from the database mid-turn. It fences itself and exits 75
 * before its lease expires (D-hosted-self-fence); a standby takes over only after expiry, and no
 * write of the old owner lands afterwards (D-hosted-write-fence): its answer, produced while cut
 * off, is nowhere in the tenant's data.
 */
export async function partition(env, context) {
  const { api } = context
  const model = mock(env)
  const stale = 'STALE-ANSWER-OF-A-FENCED-OWNER'
  const id = await startTurn(env, api, 'partition', [{ hold: true, text: stale }])
  const owner = await waitOwner(env)
  const cutAt = Date.now()
  await env.partition(owner.slot)
  // Read after the cut: the owner can't renew any more, so this expiry is final.
  const before = await lease(env)
  assert(before.owner === owner.replica, 'the cut-off replica holds the lease')
  // The model answers the cut-off owner, which now tries to commit that answer.
  await model.release('partition')
  let exited = false
  await until(async () => {
    const status = await env.status(owner.slot)
    if (status) return status.tenants === 0
    try { const result = await env.waitExit(owner.slot, 500); exited = result.code === 75; return exited } catch { return false }
  }, 'the isolated generation is retired before expiry',TTL_MS,100)
  const retiredAt = Date.now()
  assert(retiredAt < before.expiresAt, 'the partitioned boot stopped serving the tenant before expiry')
  const next = await waitOwner(env, { minEpoch: before.epoch, timeout: TTL_MS + 90000 })
  const after = await lease(env)
  assert(after.acquiredAt >= before.expiresAt - 50, 'the standby took over only after the expiry')
  log(`partition: ${next.replica} took over at epoch ${after.epoch}, ${after.acquiredAt - retiredAt} ms after the old generation retired`)
  // The generation disappears from /status when fenced. Even after that observation the
  // process may exit 75 if its cleanup reaches the supervisor deadline. Takeover happened
  // after expiry, so the old hard stop has passed; re-check the actual child before healing.
  if (!exited && !await env.status(owner.slot)) {
    const result = await env.waitExit(owner.slot, 5000)
    assert(result.code === 75, 'the partitioned boot escalated with the fenced exit code')
    exited = true
  }
  await env.heal(owner.slot)
  if (exited) {
    await env.start(owner.slot)
    await until(async () => (await env.status(owner.slot))?.ready, 'the restarted boot is ready')
  }
  const { state } = await checkRestartRecovery(env, api, id, 'partition')
  assert(!JSON.stringify(state).includes(stale), "the fenced owner's answer isn't in the Session")
  // bytea columns (Session segments, Archive bodies) dump as hex, text columns as text.
  const dump = await env.dumpData()
  const holds = value => dump.includes(value) || dump.includes(Buffer.from(value).toString('hex'))
  assert(holds('DRILL:partition'), 'the data dump holds the turn')
  assert(holds('FINAL:partition:'), "the data dump holds the new owner's answer")
  assert(!holds(stale), "no row anywhere holds the fenced owner's answer")
  log('partition: no write of the fenced owner landed; the Session resumed on the new owner')
  return { processExited: exited, retirementAfterCutMs: retiredAt - cutAt, retirementBeforeExpiryMs: before.expiresAt - retiredAt, takeoverAfterRetirementMs: after.acquiredAt - retiredAt }
}

/**
 * Rolling update from version N to N+1 with a spare slot in the process/Compose environment: start a replica of N+1, wait until it is Ready (a standby is
 * Ready, C3), stop one of N, repeat. The tenant stays served, one owner at a time; a graceful
 * stop releases the lease, so no step waits for the TTL (D-hosted-replica-lifecycle).
 */
export async function rolling(env, context, { next = 'N+1' } = {}) {
  const { api } = context
  const before = await startTurn(env, api, 'before-rollout', [])
  await until(async () => texts((await history(api, before)) || { messages: [] }).includes('FINAL:before-rollout:0'), 'a turn on N', 60000)
  const service = serviceMonitor(api)
  const handovers = []
  const old = env.slots.filter(slot => env.running(slot))
  assert(old.length === 2, 'two replicas run before the rollout')
  const free = env.slots.filter(slot => !env.running(slot))
  for (const slot of old) {
    const surge = free.shift()
    await env.start(surge, { version: next })
    await until(async () => (await env.status(surge))?.ready, `the surge replica ${surge} is ready`, 120000)
    // As an orchestrator waits for the new endpoint before stopping an old one: the proxy's
    // health check takes the Ready replica into rotation (Kubernetes adds Ready pods itself).
    if (env.entrySettleMs) await sleep(env.entrySettleMs)
    assert(env.slots.filter(item => env.running(item)).length <= 3, 'at most one replica above the desired two')
    const held = await lease(env)
    const wasOwner = (await env.status(slot))?.replica === held.owner
    const probes = wasOwner ? burst(api) : null
    const stoppedAt = Date.now()
    await env.terminate(slot)
    if (wasOwner) {
      const owner = await waitOwner(env, { minEpoch: held.epoch, timeout: 60000 })
      const after = await lease(env)
      const samples = await probes.stop()
      const inWindow = samples.filter(sample => sample.at >= stoppedAt && sample.at < after.acquiredAt)
      const handover = {
        from: slot,
        to: owner.slot,
        stopToAcquiredMs: after.acquiredAt - stoppedAt,
        epoch: after.epoch,
        windowMs: after.acquiredAt - stoppedAt,
        requests: samples.length,
        failed: samples.filter(sample => !sample.ok).length,
        heldRequests: inWindow.length,
        medianHeldMs: inWindow.map(sample => sample.ms).sort((x, y) => x - y)[Math.floor(inWindow.length / 2)] ?? 0,
        slowestHeldMs: Math.max(0, ...inWindow.map(sample => sample.ms)),
      }
      handovers.push(handover)
      log(`rolling: handover ${JSON.stringify(handover)}`)
      assert(after.acquiredAt - stoppedAt < TTL_MS, 'the handover took the released lease, not an expired one')
      assert(handover.failed === 0, `no request fails across the handover: ${JSON.stringify(samples.filter(sample => !sample.ok).slice(0, 5))}`)
      // heldRequests is reported, not required: a fast takeover can leave no sample in the
      // window. HostedStartupTests checks the mechanism with a gated start.
    }
    const exit = await env.waitExit(slot, 60000)
    assert(exit.code === 0, `a replica stopped for the rollout exits 0, not ${exit.code}`)
    free.push(slot)
    log(`rolling: replaced ${slot} by ${surge} (${next})${wasOwner ? ', ownership handed over' : ''}`)
  }
  await waitOwner(env)
  const served = await service.stop()
  const running = env.slots.filter(slot => env.running(slot))
  assert(running.length === 2 && running.every(slot => env.version(slot) === next), 'two replicas of N+1 run after the rollout')
  // The owner of N hands over once or twice: the lease may go to the other replica of N first.
  assert(handovers.length >= 1 && handovers.length <= 2, `one or two ownership handovers, not ${handovers.length}`)
  const turn = await startTurn(env, api, 'rolling', [])
  await until(async () => texts((await history(api, turn)) || { messages: [] }).includes('FINAL:rolling:0'), 'a turn on N+1', 60000)
  const earlier = await history(api, before)
  assert(earlier && texts(earlier).includes('FINAL:before-rollout:0'), 'a Session from before the rollout reads back')
  log(`rolling: ${served.requests} requests, ${served.failed} failed${served.failed ? ' ' + JSON.stringify(served.failures) : ''}, slowest ${served.slowestMs} ms`)
  // A standby holds a connection until an owner is reachable, and the new owner's port stays
  // open through the takeover (D-hosted-standby-endpoints): no request is lost.
  assert(served.failed === 0, `no request fails during the rollout: ${JSON.stringify(service.samples.filter(sample => !sample.ok).slice(0, 5))}`)
  return { handovers, served }
}

/**
 * Upgrade fence (design §8.3, D-hosted-replica-lifecycle exit codes): a replica refuses to start
 * with 78 when the schema has a migration it doesn't know whose reader floor is above its level,
 * and when the tenant's min_reader_version is above its reader version. Running replicas keep
 * serving; `db status` reports the refusal with 78 too.
 */
export async function upgradeFence(env, context) {
  const { api } = context
  const slot = env.slots.find(item => !env.running(item))
  const [[level]] = await env.sql('SELECT max(version) FROM schema_migrations')
  const [[marked, reader]] = await env.sql(`SELECT t.min_reader_version, (SELECT max(reader_version) FROM replicas) FROM tenants t WHERE t.name = '${env.tenant}'`)
  const future = Number(level) + 10000
  await env.sql(`INSERT INTO schema_migrations (version, name, sha256, reader_floor) VALUES (${future}, 'drill_future', repeat('0', 64), ${Number(level) + 1}) RETURNING version`)
  try {
    await env.start(slot)
    const exit = await env.waitExit(slot, 60000)
    assert(exit.code === 78, `a replica refuses a newer schema with 78, not ${exit.code}`)
    assert(/schema level/i.test(env.logs(slot)), 'the refusal names the schema level')
    const status = await env.cli(['db', 'status'])
    assert(status.code === 78 && /would refuse/.test(status.stdout), '`db status` reports the refusal with 78')
    log(`upgrade fence: unknown migration with reader floor ${Number(level) + 1} > level ${level}: replica and db status exit 78`)
  } finally {
    await env.sql(`DELETE FROM schema_migrations WHERE version = ${future} RETURNING version`)
  }
  // Isolate the reader-floor refusal to a cold tenant. Other tenants and the process keep serving.
  await env.sql(`WITH t AS (INSERT INTO tenants(name,min_reader_version) VALUES ('future-reader',${Number(reader)+1}) RETURNING tenant_id)
    INSERT INTO tenant_leases(tenant_id) SELECT tenant_id FROM t;
    INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'future.test','primary' FROM tenants WHERE name='future-reader'`)
  const futureTenant = await tenantRequest(env.publicUrl,null,'future.test')('GET','/api/sessions')
  assert(futureTenant.status === 503 && (await lease(env,'future-reader')).epoch === 0, 'no older reader acquires the incompatible tenant')
  const ok = await api.get('/api/sessions')
  assert(ok.status === 200, 'the running replicas kept serving')
  return { schemaLevel: Number(level), readerVersion: Number(reader) }
}

/**
 * Seeding by import (D-hosted-import): a stopped file-mode installation with a completed turn
 * is imported into a new tenant; a replica of that tenant serves it, and the file-mode sign-in
 * token and Session history carry over.
 */
export async function importSeed(env) {
  const source = await env.fileModeSource()
  const model = mock(env)
  await model.script('imported', [])
  const api = apiClient(source.url, source.token)
  await installModels(api, env.modelBaseUrl)
  await api.post('/api/sessions', { agentId: 'main', sessionId: 'drill-imported' })
  await api.post('/api/sessions/drill-imported/message', { text: 'DRILL:imported Before the import.', clientMessageId: 'imported-1' })
  await until(async () => texts((await history(api, 'drill-imported')) || { messages: [] }).includes('FINAL:imported:0'), 'the file-mode turn completes', 60000)
  await source.stop()
  const imported = await env.importSource(source, 'imported')
  assert(imported.code === 0, 'hosted import exits 0: ' + imported.stderr + imported.stdout)
  await env.sql("INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'imported.test','primary' FROM tenants WHERE name='imported'")
  const response = await tenantRequest(env.publicUrl, source.token, 'imported.test')('GET', '/api/sessions/drill-imported/history')
  assert(response.status === 200 && texts(JSON.parse(response.text)).includes('FINAL:imported:0'), 'the imported Session reads back with the file-mode token')
  const token = await env.token({ tenant: 'imported' })
  assert(token.stdout.trim() === source.token, '`hosted token --tenant imported` prints the imported token')
  log('import: file-mode installation imported; its token and Session work on a hosted replica')
  return { import: imported.stdout.trim().split('\n').slice(-3) }
}
