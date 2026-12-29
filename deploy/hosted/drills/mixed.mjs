// Two ordinary tenants use the same Session ID with different content. With the Compose
// logical names, bravo prefers 1,3,2 and coral prefers 2,3,1. Check the actual grants.
import { assert, until, sleep, tenantRequest } from './util.mjs'
import { installModels, lease, texts } from './drills.mjs'

const session = 'mixed-receipt'
const route = `/api/sessions/${session}/history`
const slugs = ['bravo', 'coral']
const receipt = slug => `FINAL:${slug}:0`

async function seed(env, slug) {
  const host = `${slug}.test`
  await env.sql(`WITH t AS (INSERT INTO tenants(name) VALUES ('${slug}') RETURNING tenant_id)
    INSERT INTO tenant_leases(tenant_id) SELECT tenant_id FROM t;
    INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'${host}','primary' FROM tenants WHERE name='${slug}'`)
  await until(async () => (await tenantRequest(env.publicUrl, null, host)('GET', '/api/sessions')).status === 401, `${slug} activation`)
  const credential = await env.token({ tenant: slug })
  assert(credential.code === 0, `obtain ${slug} credential`)
  const token = credential.stdout.trim()
  const call = tenantRequest(env.publicUrl, token, host)
  await installModels({ post: async (path, body) => {
    const r = await call('POST', path, body)
    return { status: r.status, body: JSON.parse(r.text) }
  } }, env.modelBaseUrl)
  assert((await call('POST', '/api/sessions', { agentId: 'main', sessionId: session })).status === 200, `create ${slug} Session`)
  assert((await call('POST', `/api/sessions/${session}/message`, { text: `DRILL:${slug}`, clientMessageId: slug })).status === 202, `send ${slug} turn`)
  const id = await until(async () => {
    const r = await call('GET', route)
    if (r.status !== 200) return false
    const state = JSON.parse(r.text)
    return !state.session.busy && texts(state).includes(receipt(slug)) && state.session.id
  }, `${slug} turn committed`)
  return { slug, host, id, token, overlapTurn: false }
}

async function read(base, tenant) {
  const r = await tenantRequest(base, tenant.token, tenant.host)('GET', route, undefined, { connection: 'close' })
  assert(r.status === 200, `${tenant.slug}: history HTTP ${r.status}`)
  const state = JSON.parse(r.text), parts = texts(state)
  assert(state.session.id === tenant.id && slugs.every(s => parts.includes(receipt(s)) === (s === tenant.slug)) &&
    (!tenant.overlapTurn || parts.filter(p => p === receipt(tenant.slug + '-overlap')).length === 1),
    `${tenant.slug}: wrong Session or turn receipt`)
}

// Record the actual container image ID and boot on each side of every read. Only
// attribute a path when the lease still names the same boot/epoch after the response.
async function checkpoint(env, tenants, slots) {
  const fronts = await Promise.all(slots.map(async slot => {
    const status = await env.status(slot)
    assert(status?.ready, `ready front on ${slot}`)
    return { slot, boot: status.replica, image: await env.imageId(slot) }
  }))
  const paths = []
  for (const tenant of tenants) {
    const before = await lease(env, tenant.slug)
    const owner = fronts.find(f => f.boot === before.owner)
    assert(owner && before.state === 'active', `${tenant.slug}: live grant`)
    for (const front of fronts) {
      await read(await env.frontUrl(front.slot), tenant)
      paths.push({ slug: tenant.slug, session: tenant.id, epoch: before.epoch, front: front.boot, owner: owner.boot,
        frontImage: front.image, ownerImage: owner.image, forwarded: front !== owner })
    }
    const after = await lease(env, tenant.slug)
    assert(before.owner === after.owner && before.epoch === after.epoch && after.state === 'active', `${tenant.slug}: stable grant during path checks`)
  }
  return { fronts, paths }
}

async function replace(env, tenants, stop, start) {
  await env.start(start, { version: 'N+1' })
  await until(async () => (await env.status(start))?.ready, `${start} ready`)
  await sleep(env.entrySettleMs)
  // Schedule fresh requests independently: one held response cannot stop either tenant's traffic.
  const pending = []
  const sample = () => {
    for (const tenant of tenants) {
      const at = Date.now()
      pending.push(read(env.publicUrl, tenant).then(() => ({ slug: tenant.slug, at }),
        e => ({ slug: tenant.slug, at, error: e.message, localPort: e.localPort, reusedSocket: e.reusedSocket })))
    }
  }
  const oldBoot = (await env.status(stop)).replica
  const timer = setInterval(sample, 100)
  let exit, signalled
  try {
    await env.terminate(stop)
    signalled = Date.now()
    sample()
    exit = await env.waitExit(stop, 60000)
    assert(exit.code === 0, `${oldBoot} exited ${exit.code}`)
    await until(async () => {
      const grants = await Promise.all(tenants.map(t => lease(env, t.slug)))
      return grants.every(l => l.state === 'active' && l.owner && l.owner !== oldBoot)
    }, `both tenants active after ${stop} retired`)
  } finally {
    clearInterval(timer)
  }
  const rows = await Promise.all(pending)
  const failures = rows.filter(r => r.error)
  assert(!failures.length, `history during ${stop} replacement: ${JSON.stringify(failures.slice(0, 5))}`)
  const traffic = tenants.map(({ slug }) => {
    const requests = rows.filter(r => r.slug === slug)
    const duringStop = requests.filter(r => r.at >= signalled && r.at <= exit.at).length
    assert(duringStop > 0, `${slug}: no request started during replacement`)
    return { slug, requests: requests.length, duringStop, failed: 0 }
  })
  return { oldBoot, exitCode: exit.code, traffic }
}

export async function mixed(env) {
  const images = await env.mixedImages()
  const tenants = []
  for (const slug of slugs) tenants.push(await seed(env, slug))
  const before = await checkpoint(env, tenants, ['r1', 'r2'])
  assert(before.fronts.every(f => f.image === images.old.id) && new Set(before.paths.map(p => p.owner)).size === 2, 'two baseline owners')
  await env.upgradeControlPlane()
  // A rolling-compatible reader must also boot afresh after the candidate migration.
  await env.start('r3', { version: 'N' })
  const cold = await until(async () => {
    const status = await env.status('r3')
    return status?.ready && status
  }, 'baseline cold-starts against candidate schema')
  const coldStart = { boot: cold.replica, image: await env.imageId('r3'),
    schema: Number((await env.sql('SELECT max(version) FROM schema_migrations'))[0][0]), tenants: [] }
  assert(coldStart.image === images.old.id, 'fresh baseline binary after migration')
  for (const tenant of tenants) {
    await read(await env.frontUrl('r3'), tenant)
    coldStart.tenants.push(tenant.slug)
  }
  await env.terminate('r3')
  assert((await env.waitExit('r3', 60000)).code === 0, 'fresh baseline stopped cleanly')
  const first = await replace(env, tenants, 'r1', 'r3')
  const overlap = await checkpoint(env, tenants, ['r2', 'r3'])
  for (const [from, to] of [[images.old, images.next], [images.next, images.old]])
    assert(overlap.paths.some(p => p.frontImage === from.id && p.ownerImage === to.id), `missing forwarded ${from.revision} to ${to.revision}`)
  for (const tenant of tenants) {
    const route = overlap.paths.find(p => p.slug === tenant.slug && p.frontImage !== p.ownerImage)
    const front = overlap.fronts.find(f => f.boot === route.front)
    const url = await env.frontUrl(front.slot), key = tenant.slug + '-overlap'
    const posted = await tenantRequest(url, tenant.token, tenant.host)('POST', `/api/sessions/${session}/message`,
      { text: `DRILL:${key}`, clientMessageId: key })
    assert(posted.status === 202, `${tenant.slug}: cross-version turn accepted`)
    tenant.overlapTurn = true
    await until(async () => { await read(url, tenant); return true }, `${tenant.slug}: cross-version turn committed`)
    const grant = await lease(env, tenant.slug)
    assert(grant.owner === route.owner && grant.epoch === route.epoch, 'same owner and epoch across the turn')
    route.committedTurn = key
  }
  const second = await replace(env, tenants, 'r2', 'r1')
  const after = await checkpoint(env, tenants, ['r1', 'r3'])
  assert(after.fronts.every(f => f.image === images.next.id), 'only candidate replicas remain')
  for (const { slug } of tenants) {
    const path = stage => stage.paths.find(p => p.slug === slug)
    assert(path(after).epoch > path(before).epoch, `${slug}: candidate acquired a newer generation`)
  }
  return { images, before, coldStart, first, overlap, second, after }
}
