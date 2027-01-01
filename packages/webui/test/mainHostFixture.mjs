import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { createServer } from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import puppeteer from 'puppeteer-core'
import testEnvironment from '../../../scripts/test/test-process-env.cjs'
import { waitForWebUiReady } from './webuiReadiness.mjs'

// In headless Chrome the large workbench module can stall in V8's background
// streaming parser after the response arrives. Keep the real download and module
// evaluation, but compile the complete response in the Code fixtures.
export const codeChromeArgs = ['--disable-features=ScriptStreaming']

export const sleep = milliseconds => new Promise(done => setTimeout(done, milliseconds))
export async function until(check, label, timeout = 22000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { const result = await check(); if (result) return result; await sleep(25) }
  throw new Error('Timed out: ' + label)
}
/** An element's box once nothing is dragged and the box has stayed the same for ten frames. */
export const restingBox = (page, selector, timeout = 10000) => page.evaluate(async (selector, timeout) => {
  const end = performance.now() + timeout
  let last = '', same = 0
  while (performance.now() < end) {
    await new Promise(requestAnimationFrame)
    const element = document.querySelector(selector)
    const dragged = document.documentElement.hasAttribute('data-fw-dragging') || document.querySelector('[data-session-drag-overlay], [data-workbench-tab-overlay]')
    if (!element || dragged) { same = 0; last = ''; continue }
    const { left, top, width, height, right, bottom } = element.getBoundingClientRect(), next = [left, top, width, height].join()
    same = next === last ? same + 1 : 0
    last = next
    if (same === 10) return { left, top, width, height, right, bottom }
  }
  throw new Error(`${selector} doesn't come to rest: ${last}`)
}, selector, timeout)
// With only `main` and no alternative runtime, `+` creates directly and a split options control opens the dialog.
// The planner prompt lists the operations the retention schedule requires; scripted planners
// submit exactly those, with a fixture summary.
export function requiredCompactOperations(text, summary) {
  const seen = new Map()
  for (const match of text.matchAll(/\d+\. sourceKind=(message|block), sourceStart=(\d+), sourceEnd=(\d+), level=(\d+)/g)) {
    const operation = { level: Number(match[4]), sourceKind: match[1], sourceStart: Number(match[2]), sourceEnd: Number(match[3]) }
    seen.set(`${operation.sourceKind}:${operation.sourceStart}`, { ...operation, summary: typeof summary === 'function' ? summary(operation) : summary })
  }
  return [...seen.values()]
}

// The signed-in page's document, fetched again: the Main's App route serves it uncached.
export const appDocument = page => page.evaluate(async () => {
  const response = await fetch(location.pathname, { headers: { authorization: 'Bearer ' + localStorage.getItem('foxwarm_token') } })
  return { status: response.status, cacheControl: response.headers.get('cache-control'), app: (await response.text()).includes('id="root"') }
})
export const NEW_SESSION_DIALOG_TRIGGER = 'button[aria-haspopup="dialog"]:is([aria-label="New session"], [aria-label="New session options"])'
/** Choose a section through the Management column, narrow picker or phone index. */
export async function chooseManagementSection(page, section) {
  // A viewport change updates the layout asynchronously, and it can replace the center
  // while the choice is under way. Act on whichever visible center is current until
  // the section is shown: open the picker, leave phone details or click the section.
  const root = '[data-management-center]:not([data-management-center="detached"])'
  const content = `[data-management-section-content="${section}"]`
  const deadline = Date.now() + 20000
  let failure
  while (Date.now() < deadline) {
    try {
      const state = await page.evaluate(({ root, section }) => {
        const visible = element => !!element?.getClientRects().length
        const centers = [...document.querySelectorAll(root)].filter(element => element.getClientRects().length)
        const center = centers.find(element => element.getAttribute('data-management-center') === 'phone') ?? centers[0]
        if (!center) return 'waiting'
        // A detached section may already be visible in another pane. Choose it here to focus it.
        if ([...center.querySelectorAll(`[data-management-section-content="${section}"]`)].some(visible)) return 'done'
        if ([...center.querySelectorAll(`[data-management-nav="${section}"]`)].some(visible)) return 'nav'
        if (center.getAttribute('data-management-center') === 'phone')
          return visible(center.querySelector('.mobile-management-section .mobile-header-circle')) ? 'back' : 'waiting'
        const picker = center.querySelector('[data-management-switcher]')
        if (!visible(picker)) return 'waiting'
        return picker.getAttribute('aria-expanded') === 'true' ? 'open' : 'picker'
      }, { root, section })
      if (state === 'done') return
      if (state === 'nav') {
        const clicked = await page.evaluate(({ root, section }) => {
          const visible = element => !!element?.getClientRects().length
          const centers = [...document.querySelectorAll(root)].filter(element => element.getClientRects().length)
          const center = centers.find(element => element.getAttribute('data-management-center') === 'phone') ?? centers[0]
          const nav = [...center.querySelectorAll(`[data-management-nav="${section}"]`)].find(visible)
          nav?.click()
          return !!nav
        }, { root, section })
        if (clicked) {
          const remaining = Math.max(500, deadline - Date.now())
          const shown = await page.waitForSelector(content, { visible: true, timeout: Math.min(9000, remaining) })
            .then(() => true, error => { failure = error; return false })
          if (shown) return
        }
      } else if (state === 'back' || state === 'picker') {
        await page.evaluate(({ root, action }) => {
          const visible = element => !!element?.getClientRects().length
          const centers = [...document.querySelectorAll(root)].filter(element => element.getClientRects().length)
          const center = centers.find(element => element.getAttribute('data-management-center') === 'phone') ?? centers[0]
          const target = action === 'back'
            ? center.querySelector('.mobile-management-section .mobile-header-circle')
            : center.querySelector('[data-management-switcher]')
          if (visible(target)) target.click()
        }, { root, action: state })
      }
    } catch (error) {
      failure = error
    }
    await sleep(25)
  }
  throw failure ?? new Error(`Timed out choosing Management section: ${section}`)
}

// Setup opens Models in the form view when the form can represent the file; fixtures that write exact YAML switch to the editor.
// First run shows Models alone on its own surface, without the section rail.
export async function openModelsYaml(page) {
  await page.waitForSelector('[data-management-center], [data-setup-first-run]')
  if (await page.$('[data-management-center]')) await chooseManagementSection(page, 'models')
  await page.waitForSelector('[data-models-view="yaml"]'); await page.click('[data-models-view="yaml"]')
}
export async function clickSaveModels(page) {
  await page.evaluate(() => [...document.querySelectorAll('button')].find(button => button.textContent === 'Save models' || button.textContent === 'Save and continue')?.click())
}
// Launch for drivers that spawn their own owned Main: FOXWARM_TEST_MAIN_EXECUTABLE selects a
// published Main executable, such as a NativeAOT publication; otherwise the managed assembly runs.
export function mainHostLaunch(assembly) {
  const executable = process.env.FOXWARM_TEST_MAIN_EXECUTABLE
  return executable ? [executable, []] : [join(process.env.DOTNET_ROOT || '', 'dotnet'), [assembly]]
}
// Main needs a fixed port in config.yaml before it starts. A port returned by listen(0)
// can immediately be reused by the fixture's own peers. Probe below the default ephemeral
// ranges so their listen(0) calls and outgoing connections don't take Main's port.
export async function findMainPort() {
  for (let probe = 1; ; probe++) {
    const port = randomInt(16384, 32768)
    const socket = createServer()
    socket.listen(port, '0.0.0.0')
    try {
      await once(socket, 'listening')
    } catch (error) {
      if (error.code === 'EADDRINUSE' && probe < 16) continue
      throw error
    }
    await new Promise(done => socket.close(done))
    return port
  }
}
// The managed assembly's runtime configuration with reflection-based JSON serialization off, as
// in the NativeAOT publication, so code that needs it fails here as it would in a release.
async function withoutJsonReflection(assembly, root) {
  const source = JSON.parse(await readFile(assembly.replace(/\.dll$/, '.runtimeconfig.json'), 'utf8'))
  source.runtimeOptions.configProperties = { ...source.runtimeOptions.configProperties, 'System.Text.Json.JsonSerializer.IsReflectionEnabledByDefault': false }
  const path = join(root, 'Foxwarm.no-json-reflection.runtimeconfig.json')
  await writeFile(path, JSON.stringify(source))
  return path
}
export async function createHostFixture(name, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'foxwarm-' + name + '-')), data = join(root, 'data'), work = join(data, 'agents', 'main')
  await mkdir(join(data, 'state'), { recursive: true }); await mkdir(work, { recursive: true })
  const port = await findMainPort()
  await writeFile(join(data, 'state/config.yaml'), `bot:\n  httpPort: ${port}\nllm:\n  maxOutput: 713\n  compactKeepPercent: 0.3\n`)
  const token = 'synthetic-' + name + '-api', origin = `http://127.0.0.1:${port}`, modelPath = join(data, 'state/models.yaml')
  await writeFile(join(data, 'state/token'), token)
  let host, browser, page, ownedListener = false; const hostPids = []
  async function api(method, path, body) {
    assert(ownedListener && host?.child.exitCode === null && host.child.signalCode === null, 'Fixture API requires its own bound live child.')
    const response = await fetch(origin + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json().catch(() => ({})) }
  }
  async function start() {
    const startup = { ...testEnvironment.isolatedApplicationEnv(data), FOXWARM_SYNC_FILE_LOG: '0', ...(options.env || {}), FOXWARM_DATA_DIR: data, }
    ownedListener = false
    const native = options.coreExecutable || process.env.FOXWARM_TEST_MAIN_EXECUTABLE
    const command = native || join(process.env.DOTNET_ROOT, 'dotnet')
    const assembly = resolve(options.corePath || 'dotnet/Foxwarm/bin/Debug/net10.0/Foxwarm.dll')
    const arguments_ = native ? [] : options.jsonReflection === false ? ['exec', '--runtimeconfig', await withoutJsonReflection(assembly, root), assembly] : [assembly]
    const child = spawn(command, arguments_, {
      stdio: ['ignore', 'pipe', 'pipe'], ...(options.cwd ? { cwd: options.cwd } : {}), env: startup
    })
    let output = ''
    host = { child, get output() { return output } }; hostPids.push(child.pid)
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error('Owned listener did not bind: ' + output)), 20000)
      const finish = error => { clearTimeout(timeout); child.removeListener('exit', exited); error ? reject(error) : resolve() }
      const exited = code => finish(new Error('Owned host exited before binding: ' + code + ': ' + output))
      child.once('exit', exited); child.once('error', finish)
      const observe = bytes => {
        output = (output + bytes).slice(-20000)
        const bound = /^Main HTTP listening: ([^\r\n]+)\r?\n/m.exec(output)?.[1]
        if (bound) {
          // Published Main listens on the wildcard default, or on loopback when the test's
          // config.yaml sets bot.httpHost: 127.0.0.1.
          const expected = [`http://0.0.0.0:${port}`, origin]
          if (!expected.includes(bound) || child.exitCode !== null || child.signalCode !== null) finish(new Error('Owned listener address does not match fixture: ' + bound))
          else { ownedListener = true; finish() }
        }
      }
      child.stdout.on('data', observe); child.stderr.on('data', observe)
    }).catch(async error => {
      // A host left running would keep the test process alive.
      await crash(); throw error
    })
    const health = await api('GET', '/health'); assert.equal(health.status, 200); assert.equal(health.body?.status, 'ready')
  }
  async function openApp(credential = token) {
    browser = await puppeteer.launch({ executablePath: process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', ...(options.chromeArgs || [])], userDataDir: join(root, 'browser') })
    page = await browser.newPage(); options.onPage?.(page); await page.goto(options.publicRoot || origin, { waitUntil: 'networkidle0' })
    await page.waitForSelector('input[type="password"]'); await page.type('input[type="password"]', credential); await page.click('button[type="submit"]')
    await waitForWebUiReady(page); return page
  }
  async function save(config) {
    const raw = typeof config === 'string' ? config : JSON.stringify(config, null, 2) + '\n'
    assert.equal((await api('POST', '/api/setup/models', { yaml: raw })).status, 200)
    assert.equal(await readFile(modelPath, 'utf8'), raw)
  }
  async function waitForExit() {
    let timeout
    try {
      const [code, signal] = host.child.exitCode !== null || host.child.signalCode !== null
        ? [host.child.exitCode, host.child.signalCode]
        : await Promise.race([once(host.child, 'exit'), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Owned host did not exit: ' + host.output)), options.stopTimeout ?? 12000) })])
      return { code, signal }
    } finally { clearTimeout(timeout) }
  }
  function signalStop() {
    assert(ownedListener && host?.child.exitCode === null && host.child.signalCode === null, 'Fixture shutdown requires its own live child.')
    host.child.kill('SIGTERM')
  }
  async function stop(afterAdmission) {
    assert.equal((await api('POST', '/admin/shutdown')).status, 202)
    await afterAdmission?.()
    assert.deepEqual(await waitForExit(), { code: 0, signal: null }, host.output)
  }
  const sql = (statement, parameters = [], file = 'archive-store.sqlite') => JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import sqlite3,json,sys; c=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True); print(json.dumps(c.execute(sys.argv[2],json.loads(sys.argv[3])).fetchall()))', join(data, 'state', file), statement, JSON.stringify(parameters)], { encoding: 'utf8' }))
  async function crash() {
    if (host && host.child.exitCode === null && host.child.signalCode === null) { const exited = once(host.child, 'exit').catch(() => {}); host.child.kill('SIGKILL'); await exited }
  }
  // A failing test calls this before cleanup. The owned Main log and the host output tail go to the
  // runner's per-attempt artifact directory, which CI uploads on failure. Session state, journals,
  // tokens, models and the browser profile stay out of uploaded artifacts.
  async function retainDiagnostics() {
    const artifacts = process.env.FOXWARM_E2E_SCREENSHOT_DIR
    if (!artifacts) return
    const target = join(artifacts, 'owned-main')
    try {
      await mkdir(target, { recursive: true })
      await cp(join(data, 'state/logs'), join(target, 'logs'), { recursive: true }).catch(error => { if (error?.code !== 'ENOENT') throw error })
      if (host) await writeFile(join(target, 'host-output-tail.log'), host.output)
      console.error('Retained owned Main diagnostics: ' + target)
    } catch (error) { console.error('Could not retain owned Main diagnostics: ' + (error?.stack || error)) }
  }
  async function cleanup() {
    if (browser) await browser.close().catch(() => {})
    await crash()
    // On Windows a command the test started can still hold its working directory for a moment.
    if (process.env.FOXWARM_KEEP_E2E_ROOT !== '1') await rm(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 }); else console.log('Retained owned root: ' + root)
  }
  return { root, data, work, modelPath, origin, token, port, api, start, openApp, save, stop, signalStop, waitForExit, crash, sql, retainDiagnostics, cleanup, hostPids, get output() { return host?.output } }
}
