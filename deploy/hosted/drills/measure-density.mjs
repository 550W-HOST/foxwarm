#!/usr/bin/env node
// Linux process drill. Use the published NativeAOT Main as FOXWARM_DRILL_BINARY.
//   node deploy/hosted/drills/measure-density.mjs --report density.json [--burst] [--pg-connections 400]
// Both modes hold 150 model calls. By default 18 clients finish and recycle turns;
// --burst releases the models together and gives every busy Session its own client.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { processEnvironment } from './env-process.mjs'
import { installModels, mock, texts } from './drills.mjs'
import { assert, getJson, log, sleep, tenantRequest, until } from './util.mjs'

const { values } = parseArgs({ options: {
  report: { type: 'string' }, burst: { type: 'boolean', default: false }, 'pg-connections': { type: 'string', default: '200' },
} })
const { report, burst } = values
const pgConnections = Number(values['pg-connections'])
if (!Number.isSafeInteger(pgConnections) || pgConnections < 1) throw new Error('Expected a positive --pg-connections integer.')
if (!report || !process.env.FOXWARM_DRILL_BINARY) throw new Error('Supply --report FILE and FOXWARM_DRILL_BINARY.')
const env = await processEnvironment({ postgresOptions: `-c max_connections=${pgConnections} -c log_line_prefix='%m [%p] %u@%d %a '` })
const slots = env.slots
const slugs = Array.from({ length: 100 }, (_, i) => `density-${String(i).padStart(3, '0')}`)
const data = { started: Date.now(), burst, pgConnections, samples: [], latency: [], counters: [], distribution: {}, progress: {} }
const save = () => writeFileSync(report, JSON.stringify(data, null, 2) + '\n')
const boots = new Map(), credentials = new Map()
let operator, timer, stage = 'boot'

async function pool(items, concurrency, fn) {
  const queue = items.entries()
  return Promise.all(Array.from({ length: concurrency }, async () => {
    for (const [i, item] of queue) await fn(item, i)
  }))
}

function sample() {
  const row = { at: Date.now(), stage, replicas: {} }
  for (const [slot, boot] of boots) {
    const dir = `/proc/${boot.child.pid}`
    if (!boot.running) { row.replicas[slot] = { exit: boot.exit }; continue }
    try {
      const status = readFileSync(`${dir}/status`, 'utf8')
      const value = name => Number(status.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm'))?.[1])
      row.replicas[slot] = { rssKiB: value('VmRSS'), peakKiB: value('VmHWM'), anonKiB: value('RssAnon'), threads: value('Threads'), fds: readdirSync(`${dir}/fd`).length }
    } catch (error) {
      // Exit/reaping can race a /proc read. Keep collecting the other replicas.
      row.replicas[slot] = { sampleError: error.code }
    }
  }
  if (stage === 'busy' || stage === 'completing-turns') {
    try {
      // Exclude this observer connection. Connections can peak between samples.
      row.pgClients = JSON.parse(env.psql(`SELECT coalesce(json_object_agg(app,n),'{}') FROM (
        SELECT coalesce(nullif(application_name,''),'(unnamed)') app, count(*) n FROM pg_stat_activity
        WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend' GROUP BY 1) clients`))
    } catch (error) { row.pgSampleError = error.message.split('\n').at(-1) }
  }
  data.samples.push(row)
  save()
}

function phase(label) {
  stage = label
  log(stage)
  sample()
}

async function control(method, path, body, expected = 200) {
  const response = await fetch(env.operatorUrl + '/operator/v1' + path, {
    method, headers: { authorization: 'Bearer ' + operator, 'content-type': 'application/json' },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(45000),
  })
  assert(response.status === expected, `${method} operator ${path}: HTTP ${response.status}`)
  return response.json()
}

async function tenant(slug, method, path, body, expected = 200, base = env.publicUrl) {
  const result = await tenantRequest(base, credentials.get(slug), slug + '.test')(method, path, body)
  assert(result.status === expected, `${slug} ${method} ${path}: HTTP ${result.status}`)
  return result.text ? JSON.parse(result.text) : null
}

async function placement(label, predicate) {
  return until(async () => {
    const { tenants, replicas } = await control('GET', '/placement')
    const bySlot = Object.fromEntries(slots.map(slot => {
      const boot = replicas.find(r => r.name === slot)
      const rows = tenants.filter(t => t.owner === boot.id)
      return [slot, { activeTenants: rows.length, reportedTenants: rows.filter(t => t.hot != null).length,
        tenantsWithOwners: rows.filter(t => t.hot > 0).length, hot: rows.reduce((n,t) => n + t.hot, 0), busy: rows.reduce((n,t) => n + t.busy, 0) }]
    }))
    data.distribution[label] = { at: Date.now(), replicas, tenants, bySlot }
    save()
    return predicate(Object.values(bySlot)) && data.distribution[label]
  }, label, 60000, 1000)
}

function resourceErrors() {
  const count = (log, pattern) => {
    try { return [...readFileSync(`${env.root}/logs/${log}.log`, 'utf8').matchAll(pattern)].length }
    catch (error) { if (error.code !== 'ENOENT') throw error; return null }
  }
  return {
    postgresForkFailures: count('postgres', /could not fork new process/g),
    postgresConnectionRefusals: count('postgres', /(?:too many clients already|remaining connection slots are reserved)/g),
    threadStartFailures: Object.fromEntries(slots.map(slot => [slot, count(slot, /at System\.Threading\.Thread\.StartCore/g)])),
  }
}

async function counters(label) {
  await env.sql('CHECKPOINT')
  const [[mxid, offset, age, memberBytes, commits, nextXid, freezeMaxAge]] = await env.sql(`SELECT next_multixact_id, next_multi_offset,
    mxid_age(datminmxid), (SELECT coalesce(sum((pg_stat_file('pg_multixact/members/'||f)).size),0) FROM pg_ls_dir('pg_multixact/members') f),
    (SELECT xact_commit FROM pg_stat_database WHERE datname=current_database()), pg_snapshot_xmax(pg_current_snapshot()),
    current_setting('autovacuum_multixact_freeze_max_age') FROM pg_control_checkpoint(), pg_database WHERE datname=current_database()`)
  data.counters.push({ label, at: Date.now(), mxid: +mxid, offset: +offset, databaseAge: +age, memberBytes: +memberBytes, commits: +commits, nextXid: +nextXid, freezeMaxAge: +freezeMaxAge })
  save()
}

async function message(s, key, pad = '') {
  await tenant(s.slug, 'POST', `/api/sessions/${encodeURIComponent(s.id)}/message`, { text: `DRILL:${key} ${pad}`, clientMessageId: key }, 202)
}

async function finished(s, key) {
  await until(async () => {
    const history = await tenant(s.slug, 'GET', `/api/sessions/${encodeURIComponent(s.id)}/history`)
    return !history.session.busy && texts(history).includes(`FINAL:${key}:0`)
  }, `${key} idle with the answer`, 90000, 250)
}

async function createSessions(sessions) {
  await pool(sessions, 6, s => tenant(s.slug, 'POST', '/api/sessions', { agentId: 'main', sessionId: s.id }))
}

async function latency(owners, label) {
  // Interleave equal numbers of direct-owner and single-hop requests to the same catalogs.
  // Each tenant's grant must match before and after, otherwise its path label is invalid.
  const ops = owners.flatMap(({ slot, slug, id }) => ['owner','forwarded'].map(path => ({ slot, slug, id, path })))
  await pool(ops, 6, async ({ slot, slug, id, path }) => {
    const start = performance.now()
    const edge = path === 'owner' ? slot : slots[(slots.indexOf(slot) + 1) % slots.length]
    const body = await tenant(slug, 'GET', '/api/sessions', undefined, 200, env.replicaUrl(edge))
    assert(body.sessions.some(row => row.id === id), `${slug} catalog includes ${id}`)
    data.latency.push({ label, slug, edge, slot, path, ms: performance.now() - start })
  })
}

async function measure(replicaLost) {
  await env.setup()
  const token = await env.cli(['operator','token','create'])
  assert(token.code === 0, 'operator token created')
  operator = token.stdout.trim()
  for (const slot of slots) {
    const boot = await env.start(slot)
    boots.set(slot, boot)
    boot.exited.then(exit => replicaLost(new Error(`${slot} exited: ${exit.signal ?? exit.code}`)))
  }
  await until(async () => (await Promise.all(slots.map(s => env.status(s)))).every(s => s?.ready), 'three ready boots')
  for (const boot of boots.values()) assert(!readFileSync(`/proc/${boot.child.pid}/maps`, 'utf8').includes('libcoreclr.so'), 'replica is native')
  phase('empty')
  timer = setInterval(sample, 2000)
  const setup = new Map()
  await pool(slugs, 4, async slug => {
    const result = await control('POST', '/tenants', { slug, primaryHostname: slug + '.test', profile: 'hosted' }, 201)
    setup.set(slug, result.setupToken)
  })
  phase('provisioned')
  await counters('before-activation')
  await pool(slugs, 4, async slug => {
    const result = await tenant(slug, 'POST', '/api/auth', { token: setup.get(slug) })
    assert(result.instanceToken, 'setup token exchanged')
    credentials.set(slug, result.instanceToken)
    data.progress.signedIn = credentials.size
  })
  const residents = await placement('resident', rows => rows.reduce((n,r) => n + r.reportedTenants, 0) === 100)
  phase('resident')
  const hot = [], busy = []
  for (const slot of slots) {
    const boot = residents.replicas.find(r => r.name === slot)
    const active = residents.tenants.filter(t => t.owner === boot.id).slice(0, 20)
    assert(active.length === 20, `20 selectable tenants on ${slot}`)
    for (const { slug } of active) {
      const id = await installModels({ post: async (path, body) => ({ status: 200, body: await tenant(slug, 'POST', path, body) }) }, env.modelBaseUrl)
      assert(id, `first-run Session created for ${slug}`)
      hot.push({ slot, slug, id })
    }
    for (let i = 0; i < 50; i++) busy.push({ slot, slug: active[i % active.length].slug, id: `turn-${i.toString().padStart(2, '0')}-${slot}` })
  }
  phase('warming')
  busy.sort((a,b) => a.id.localeCompare(b.id)) // interleave all three replicas
  await pool(hot, 9, async s => {
    const key = `warm-${s.slug}`
    await message(s, key, 'x'.repeat(8192))
    await finished(s, key)
  })
  await placement('hot-idle', rows => rows.every(r => r.hot === 20 && !r.busy))
  phase('hot-idle')
  await latency(hot, stage)
  await counters('before-busy')
  phase('busy-ramp')
  const model = mock(env)
  await createSessions(busy)
  await pool(busy, 12, async s => {
    assert((await model.script(s.id, [{ hold: true }])).ok, 'script installed')
    await message(s, s.id)
  })
  await until(async () => {
    const requests = await getJson(env.mockUrl + '/__drill/requests')
    const held = new Set(requests.filter(r => r.turn && !r.answered && !r.closed).map(r => r.key))
    data.progress.held = busy.filter(s => held.has(s.id)).length
    return data.progress.held === busy.length
  }, '150 distinct model requests held simultaneously', 90000)
  await placement('busy', rows => rows.every(r => r.busy === 50))
  phase('busy')
  await latency(hot, stage)
  const check = await placement('after-probes', rows => rows.every(r => r.busy === 50))
  for (const t of residents.tenants) {
    const now = check.tenants.find(row => row.slug === t.slug)
    assert(t.owner === now.owner && t.epoch === now.epoch, `stable path for ${t.slug}`)
  }
  phase('completing-turns')
  await counters('before-completions')
  const release = async s => assert((await model.release(s.id)).ok, 'turn released')
  data.progress.heldTurnsVerified = 0
  const verify = async s => { await finished(s, s.id); data.progress.heldTurnsVerified++ }
  if (burst) {
    await pool(busy, 12, release)
    await pool(busy, 12, verify)
  } else {
    await pool(busy, 18, async s => { await release(s); await verify(s) })
  }
  // Repeated overlapping completed turns, separate from the quiet model-hold plateau.
  await counters('before-turn-loop')
  const deadline = Date.now() + 45000
  data.progress.loopTurns = 0
  const available = [...busy]
  let next = 0
  await Promise.all(Array.from({ length: burst ? busy.length : 18 }, async () => {
    while (next < busy.length || Date.now() < deadline) {
      const i = next++, s = available.shift()
      const key = `${s.id}-loop-${i}`
      await message(s, key)
      await finished(s, key)
      available.push(s)
      data.progress.loopTurns++
    }
  }))
  await counters('after-turn-loop')
  await placement('settled', rows => rows.every(r => r.busy === 0))
  phase('settled')
  const [[sessions, historyBytes]] = await env.sql('SELECT count(DISTINCT lifetime_id), sum(byte_length) FROM session_segments')
  data.history = { sessions: +sessions, segmentBytes: +historyBytes }
  await pool(check.tenants, 4, t => control('POST', `/tenants/${t.slug}/release`, { tenantId: t.tenantId, owner: t.owner, epoch: t.epoch }, 202))
  await placement('retired', rows => rows.every(r => r.activeTenants === 0))
  await until(async () => (await Promise.all(slots.map(s => env.status(s)))).every(s => s?.ready && s.tenants === 0), 'boots remain ready with zero resident generations')
  phase('retired')
  await sleep(15000)
  await counters('after-retirement')
  phase('retired+15s')
  data.completed = true
}

try {
  // A dead owner invalidates density measurements. Do not wait for all history reads,
  // placement handoffs or model calls to time out before recording the observed exit.
  let replicaLost
  const exited = new Promise((_, reject) => { replicaLost = reject })
  await Promise.race([exited, measure(replicaLost)])
} catch (error) {
  data.failure = { stage, detail: error.message }
  if (stage === 'completing-turns') {
    // Inspect durable outcomes across all tenants before dismantling a failed fixture.
    // The final marker is unique to the first held turn of each synthetic Session.
    try {
      data.failure.turnOutcomes = (await env.sql(`SELECT h.session_id, c.busy,
          bool_or(position(('FINAL:' || h.session_id || ':0') in convert_from(s.records,'UTF8')) > 0),
          bool_or(convert_from(s.records,'UTF8') LIKE '%Run failed%'),
          bool_or(convert_from(s.records,'UTF8') ~ '(53300|remaining connection slots|too many clients)')
        FROM session_catalog c JOIN session_heads h USING(tenant_id,session_id)
        LEFT JOIN session_segments s USING(tenant_id,lifetime_id)
        WHERE h.session_id LIKE 'turn-%' GROUP BY h.tenant_id,h.session_id,c.busy ORDER BY h.session_id`))
        .map(([id,busy,answer,notice,connections]) => ({ id, busy: +busy, answer: answer === 't', failureNotice: notice === 't', connectionErrorInHistory: connections === 't' }))
      const pgLog = readFileSync(`${env.root}/logs/postgres.log`, 'utf8')
      data.failure.pgRefusals = pgLog.split('\n').filter(line => /FATAL:.*(?:remaining connection slots|too many clients)/.test(line))
    } catch (inspectionError) { data.failure.inspectionError = inspectionError.message }
  }
  sample()
  throw error
} finally {
  clearInterval(timer)
  data.resourceErrors = resourceErrors()
  save()
  await env.teardown()
}
