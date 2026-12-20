#!/usr/bin/env node
// Runs the atlas tours against one Tidepool installation.
//
//   node packages/webui/atlas/run-tours.mjs [tour ...]      run these tours (default: all)
//   node packages/webui/atlas/run-tours.mjs --serve         start Tidepool and keep it running;
//                                                           writes its URL and token to --state
//   node packages/webui/atlas/run-tours.mjs --attach <state.json> [tour ...]
//                                                           run tours against a served Tidepool
//
// Screenshots go to FOXWARM_SCREENSHOT_DIR through shot(); without it the tours only drive
// the WebUI. A failing step is reported and the tour moves on, so one broken screen does not
// cost the others. The exit code is 1 when any step failed.
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { launchBrowser, openPage, sleep, startTidepool } from './tour-host.mjs'

const toursDir = join(import.meta.dirname, 'tours')

export async function loadTours(names) {
  const available = (await readdir(toursDir)).filter(name => name.endsWith('.mjs')).map(name => basename(name, '.mjs')).sort()
  const selected = names?.length ? names : available
  for (const name of selected) if (!available.includes(name)) throw new Error(`Unknown tour ${name}; available: ${available.join(', ')}`)
  return Promise.all(selected.map(async name => ({ name, module: await import(join(toursDir, `${name}.mjs`)) })))
}

// Session helpers that work against a served installation too.
function sessionHelpers(api) {
  const path = id => `/sessions/${encodeURIComponent(id)}`
  const state = id => api('GET', `${path(id)}/state`)
  async function waitFor(check, label, timeoutMs = 60000, intervalMs = 200) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const value = await check()
      if (value) return value
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
      await sleep(intervalMs)
    }
  }
  return {
    state,
    waitFor,
    async createSession({ agentId, sessionId, displayName, parentSessionId, cwd }) {
      let id = `${agentId}/${sessionId}`
      const existing = await api('GET', `${path(id)}/state`).then(() => true, () => false)
      if (!existing) {
        // The server composes the ID (the default Agent's Sessions have no Agent prefix).
        const created = await api('POST', '/sessions', { agentId, sessionId, ...(parentSessionId ? { parentSessionId } : {}) })
        id = created?.sessionId || created?.session?.id || created?.id || id
      }
      if (displayName) await api('POST', `${path(id)}/name`, { name: displayName })
      if (cwd) await api('POST', `${path(id)}/cwd`, { cwd })
      return id
    },
    async send(id, text) {
      await api('POST', `${path(id)}/message`, { text })
      await waitFor(async () => { const value = await state(id); return value.busy || value.queueLength > 0 }, `${id} to accept input`, 5000).catch(() => {})
    },
    async waitIdle(id, { quietMs = 1200, timeoutMs = 90000 } = {}) {
      let idleSince = 0
      await waitFor(async () => {
        const value = await state(id)
        if (value.busy || value.queueLength > 0) { idleSince = 0; return false }
        idleSince ||= Date.now()
        return Date.now() - idleSince >= quietMs
      }, `${id} to become idle`, timeoutMs)
    },
    stop: id => api('POST', `${path(id)}/stop`, {}),
  }
}

export async function runTours({ names, attach, log = console.log } = {}) {
  const tours = await loadTours(names)
  // Main runs in a process group of its own, so a signal to this process doesn't reach it:
  // close what was started on every way out, including SIGTERM from the generator's timeout.
  const owned = { extra: [] }
  let closing
  const close = () => closing ||= (async () => {
    for (const release of owned.extra) await release().catch(error => log(`Cleaning up: ${error.message}`))
    await owned.browser?.close().catch(error => log(`Closing the browser: ${error.message}`))
    await owned.tidepool?.close().catch(error => log(`Stopping Tidepool: ${error.message}`))
  })()
  const interrupt = signal => { log(`Stopping on ${signal}`); close().finally(() => process.exit(1)) }
  process.once('SIGTERM', interrupt)
  process.once('SIGINT', interrupt)
  try {
    return await runWith(tours, attach, log, owned)
  } finally {
    process.off('SIGTERM', interrupt)
    process.off('SIGINT', interrupt)
    await close()
  }
}

async function runWith(tours, attach, log, owned) {
  let tidepool
  if (attach) {
    const served = JSON.parse(await readFile(attach, 'utf8'))
    const api = async (method, path, body) => {
      const response = await fetch(`${served.baseUrl}/api${path}`, { method, headers: { Authorization: `Bearer ${served.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      const text = await response.text()
      if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`)
      try { return JSON.parse(text) } catch { return text }
    }
    tidepool = { ...served, api, close: async () => {} }
  } else {
    const all = await loadTours()
    log('Starting Tidepool (about a minute and a half)')
    tidepool = await startTidepool({ log: () => {}, turns: context => all.flatMap(tour => tour.module.turns?.(context) || []) })
  }
  owned.tidepool = tidepool
  Object.assign(tidepool, sessionHelpers(tidepool.api))
  const browser = owned.browser = await launchBrowser()
  const failures = []
  for (const tour of tours) {
    log(`Tour ${tour.name}`)
    const pages = []
    const t = {
      tidepool,
      browser,
      workspace: tidepool.workspace || join(tidepool.root || '', 'work/tidepool'),
      async open(options) { const page = await openPage(browser, tidepool, options); pages.push(page); return page },
      // Also runs when the runner is stopped mid-tour; it must tolerate running twice.
      closeOnExit(release) { owned.extra.push(release) },
      async step(label, action) {
        try { await action() } catch (error) {
          failures.push(`${tour.name}: ${label}: ${error.message}`)
          log(`  FAILED ${label}: ${error.stack || error}`)
        }
      },
    }
    try { await tour.module.default(t) } catch (error) {
      failures.push(`${tour.name}: ${error.message}`)
      log(`  FAILED ${tour.name}: ${error.stack || error}`)
    }
    for (const page of pages) await page.closeContext?.().catch(() => {})
  }
  return failures
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  const option = name => { const index = args.indexOf(name); if (index < 0) return undefined; const [, value] = args.splice(index, 2); return value }
  const stateFile = option('--state') || join(process.env.TMPDIR || '/tmp', 'fw-atlas-serve.json')
  const attach = option('--attach')
  if (args.includes('--serve')) {
    const all = await loadTours()
    const tidepool = await startTidepool({ log: () => {}, turns: context => all.flatMap(tour => tour.module.turns?.(context) || []) })
    await writeFile(stateFile, JSON.stringify({ baseUrl: tidepool.baseUrl, token: tidepool.token, root: tidepool.root, workspace: tidepool.workspace, modelUrl: tidepool.modelUrl }))
    console.log(`Tidepool at ${tidepool.baseUrl}; state in ${stateFile}. Ctrl+C stops it.`)
    await new Promise(done => { process.once('SIGINT', done); process.once('SIGTERM', done) })
    await tidepool.close()
  } else {
    const failures = await runTours({ names: args.filter(arg => !arg.startsWith('--')), attach })
    if (failures.length) {
      console.log(`\n${failures.length} tour step(s) failed:\n${failures.map(line => `- ${line}`).join('\n')}`)
      process.exitCode = 1
    }
  }
}
