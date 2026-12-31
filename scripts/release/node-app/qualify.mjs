#!/usr/bin/env node
// Qualifies an installed Foxwarm Node app package through the OS, against an owned Main-like
// protocol peer: pairing by link with the native confirmation, the core's file, exec and
// trigger paths through the app executable, the connection states, Pause, single instance,
// the installer's exit request, upgrade and uninstall. Platform actions come from a driver
// (driver-windows.mjs, driver-macos.mjs); steps a platform can't do are skipped by its
// capabilities.
// Usage: node scripts/release/node-app/qualify.mjs --package <setup.exe | app zip> [--report <file>]
// Needs `ws` on NODE_PATH (an isolated install, as for the native CLI qualification).
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile, rm, realpath, chmod, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, platform, release } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { parseArgs } from 'node:util'
import { NodePeer, until, pairingLink } from './peer.mjs'

const { values: options } = parseArgs({ options: { package: { type: 'string' }, report: { type: 'string' }, root: { type: 'string' } } })
assert(options.package, '--package is required')
const windows = process.platform === 'win32'
const { Driver, capabilities } = await import(windows ? './driver-windows.mjs' : './driver-macos.mjs')

// A non-ASCII owned root: installation, app state, Agent files.
const root = options.root ?? join(await realpath(tmpdir()), 'fw-node-app-é测试-' + process.pid)
await mkdir(root, { recursive: true })
const appDir = join(root, 'data')
const driver = new Driver(root)
const peer = new NodePeer()
const evidence = { os: { platform: platform(), release: release() }, steps: [] }
// macOS: the app resolves commands' environment from the user's login shell (design 2.6). An
// owned zsh startup directory proves it: its .zprofile adds a variable and a PATH entry.
const loginShell = join(root, 'login-shell')
const environment = language => ({
  ...process.env, FOXWARM_NODE_APP_DIR: appDir, FOXWARM_NODE_APP_LANGUAGE: language, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  ...(windows ? {} : { SHELL: loginShell }),
})
const env = environment('en')
const host = () => `127.0.0.1:${peer.port}`
const agent = join(appDir, 'agents', 'main')

async function step(name, action) {
  const started = Date.now()
  process.stderr.write(`[qualify] ${name}\n`)
  await action()
  evidence.steps.push({ name, seconds: Math.round((Date.now() - started) / 100) / 10 })
}

// The reply's result (or error); a reply without it fails showing the whole reply.
function resultOf(reply) { assert(reply.result, JSON.stringify(reply)); return reply.result }
function errorOf(reply) { assert(reply.error, JSON.stringify(reply)); return reply.error }

const strip = text => text.trim().replace(/^\[(.*)\]$/, '$1').trim()
async function menu() { return (await driver.menu()).map(strip) }
async function stateLine() { return (await menu())[0] }
async function waitLine(expected, label, timeout = 60000) {
  let last
  await until(async () => { last = await stateLine(); return typeof expected === 'string' ? last === expected : expected.test(last) }, `${label} (last: ${last})`, timeout)
}
async function running() { return (await driver.processes()).filter(row => !/--exit|--open-url/.test(row.commandLine ?? '')) }
async function startApp(args = ['--background'], launchEnv = env) {
  driver.start(args, launchEnv)
  await until(async () => (await running()).length === 1, 'the app runs')
}
async function quitApp() {
  await driver.menuCommand('Quit Foxwarm Node')
  await until(async () => (await running()).length === 0, 'the app quits')
}
async function registered(after) {
  return await until(() => peer.connections.slice(after).find(connection => connection.registered && !connection.closed), 'registration', 60000)
}

try {
  await peer.start()
  peer.issue('app-smoke', 'synthetic-app-first')

  if (windows)
    await step('silent install into a non-ASCII directory registers the scheme and sign-in start', async () => {
      evidence.setupLog = await driver.install(options.package)
      const registrations = await driver.registrations()
      assert.equal(registrations.scheme, `"${driver.executable}" --open-url "%1"`)
      assert.equal(registrations.protocol, '')
      assert.equal(registrations.run, `"${driver.executable}" --background`)
    })
  else
    await step('the extracted bundle in a non-ASCII directory handles foxwarm-node links', async () => {
      evidence.installed = await driver.install(options.package)
      const zdot = join(root, 'zdot')
      await mkdir(zdot, { recursive: true })
      await writeFile(join(zdot, '.zprofile'), `export FOXWARM_LOGIN_SHELL_MARK=from-zprofile\nexport PATH="${join(root, 'login-tools')}:$PATH"\necho 'profile output'\n`)
      await writeFile(loginShell, `#!/bin/sh\nZDOTDIR='${zdot}' exec /bin/zsh "$@"\n`)
      await chmod(loginShell, 0o755)
      // lsregister returns before the database settles; poll briefly.
      let registrations
      try {
        await until(async () => (registrations = await driver.registrations()).scheme === driver.app, 'LaunchServices sends foxwarm-node links to the extracted bundle', 30000)
      } catch (error) {
        evidence.launchServices = { handler: registrations?.scheme, record: await driver.launchServicesRecord() }
        throw error
      }
      assert.equal(registrations.loginStart, false)
    })

  await step('not paired: the menu offers the paste path', async () => {
    await startApp()
    const items = await menu()
    assert.equal(items[0], 'Not connected')
    assert.deepEqual(items.slice(1, 3), ['Paste pairing code', 'How to connect…'])
    assert(items.includes('Quit Foxwarm Node'))
    // macOS: About, the logs and Uninstall sit in More.
    if (!windows) assert.deepEqual(items.slice(-2), ['More', 'Quit Foxwarm Node'])
  })

  await step('a link through ShellExecute shows the confirmation; Cancel changes nothing', async () => {
    await driver.openLink(pairingLink(peer.url, 'app-smoke', 'synthetic-app-first'), env)
    const dialog = await driver.dialog()
    assert.equal(dialog.title, 'Foxwarm Node')
    assert(dialog.texts.some(text => text === `Connect this computer to ${host()} as app-smoke?`), JSON.stringify(dialog))
    assert(dialog.texts.some(text => text.includes('without asking')))
    // Windows lists buttons in dialog order; macOS Accessibility lists them as laid out.
    assert.deepEqual(dialog.buttons.filter(name => ['Connect', 'Cancel'].includes(name)).sort(), ['Cancel', 'Connect'])
    await driver.press('Cancel')
    await new Promise(done => setTimeout(done, 1500))
    assert.equal(peer.connections.length, 0)
    // The forwarding process is gone; only the app runs.
    assert.equal((await driver.processes()).length, 1)
  })

  await step('Connect pairs and registers as an app Node', async () => {
    await driver.openLink(pairingLink(peer.url, 'app-smoke', 'synthetic-app-first'), env)
    await driver.dialog()
    await driver.press('Connect')
    const connection = await registered(0)
    const launch = connection.registration.launchInfo
    assert.equal(launch.method, 'app')
    assert.equal(launch.platform, windows ? 'win32' : 'darwin')
    assert.equal(launch.stateDir, join(appDir, 'state'))
    assert.equal(connection.registration.nodeType, 'cli-node')
    await waitLine(`Connected to ${host()} as app-smoke`, 'connected line')
    const credential = join(appDir, 'state', windows ? 'credential.bin' : 'credential.json')
    const stored = await readFile(credential)
    if (windows) assert(!stored.includes('synthetic-app-first'), 'the credential is protected')
    else assert.equal((await stat(credential)).mode & 0o777, 0o600, 'the credential file is owner-only')
    if (capabilities.launchAgent) {
      // Start at login turns on after the first successful pairing (design Q11).
      await until(async () => (await driver.loginStart()).enabled, 'Start at login defaulted')
      assert.deepEqual(await driver.loginStart(), { enabled: true, loaded: false })
      const plist = (await readFile(driver.plist, 'utf8')).normalize('NFC')
      assert(plist.includes(`<string>${driver.executable}</string>\n    <string>--background</string>`), plist)
      assert(plist.includes(`<key>FOXWARM_NODE_APP_DIR</key>\n    <string>${appDir}</string>`), plist)
      assert((await menu()).includes('Start at login'))
    }
    evidence.registration = { launchInfo: launch, capabilities: Object.keys(connection.registration.capabilities ?? {}) }
  })

  await step('core: Unicode files, foreground exec and the trigger through the app executable', async () => {
    const written = await peer.tool('write', { filePath: 'ordinary é🙂.txt', content: 'app file\né🙂', createDirs: true })
    assert.equal(written.type, 'tool_call_response', JSON.stringify(written))
    assert.equal(await readFile(join(agent, 'ordinary é🙂.txt'), 'utf8'), 'app file\né🙂')
    const read = resultOf(await peer.tool('read', { filePath: 'ordinary é🙂.txt' }, { programmatic: true }))
    assert.equal(read.content, 'app file\né🙂')
    const exec = resultOf(await peer.tool('exec', { command: windows ? 'Write-Output "app é🙂 $env:fw_agentdir"; exit 3' : 'printf "app é🙂 %s\\n" "$fw_agentdir"; exit 3', timeout: 30 }, { programmatic: true }))
    assert.equal(exec.status, 'completed', JSON.stringify(exec))
    assert.equal(exec.exitCode, 3, JSON.stringify(exec))
    assert.equal(exec.content.replaceAll('\r\n', '\n'), `app é🙂 ${agent}\n`)
    const metadata = await until(async () => JSON.parse(await readFile(join(appDir, 'state', 'node_local_trigger.json'), 'utf8')), 'trigger metadata')
    const helper = windows
      ? spawn(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', metadata.scriptFile, 'main/owned', 'app trigger é🙂'], { stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('/bin/sh', [metadata.scriptFile, 'main/owned', 'app trigger é🙂'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    helper.stdout.setEncoding('utf8')
    helper.stdout.on('data', bytes => { output += bytes })
    assert.equal((await once(helper, 'exit'))[0], 0, 'the GUI-subsystem trigger helper reports its exit code')
    assert.deepEqual(JSON.parse(output), { success: true })
    assert(peer.framesOf('session_event').some(frame => frame.message === 'app trigger é🙂'))
    if (!windows) {
      const shell = resultOf(await peer.tool('exec', { command: 'printf "%s|%s" "$FOXWARM_LOGIN_SHELL_MARK" "$PATH"', timeout: 30 }, { programmatic: true }))
      const [mark, path] = shell.content.split('|')
      assert.equal(mark, 'from-zprofile', 'commands start from the login shell environment')
      assert(path.split(':').includes(join(root, 'login-tools')), path)
    }
  })

  await step('desktop tools: status, a screenshot, marks, a validated move and desktop sharing modes', async () => {
    const status = await peer.tool('desktop_status', {}, { programmatic: true })
    assert.equal(status.type, 'tool_call_response', JSON.stringify(status))
    evidence.desktopStatus = status.result
    assert.equal(status.result.platform, windows ? 'windows' : 'macos')
    const { ready, reason } = status.result
    if (ready || (!windows && reason === 'accessibility_required')) {
      const shot = await peer.tool('desktop_screenshot', {}, { programmatic: true })
      assert.equal(shot.type, 'tool_call_response', JSON.stringify(shot).slice(0, 500))
      const { frame, width, height, inlineData } = shot.result
      const image = Buffer.from(inlineData.data, 'base64')
      if (inlineData.mimeType === 'image/png') assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [width, height])
      evidence.desktopScreenshot = { width, height, mimeType: inlineData.mimeType, bytes: image.length }
      const marked = await peer.tool('desktop_annotate', { frame, marks: [{ type: 'circle', x: 50, y: 50 }] })
      assert.equal(resultOf(marked).shown, 1, JSON.stringify(marked))
      assert.equal(resultOf(await peer.tool('desktop_annotate', { marks: [] })).shown, 0)
      const invalid = await peer.tool('desktop_action', { frame, actions: [{ type: 'move', x: 1, y: 1 }, { type: 'type', text: 'a\nb' }] })
      assert.equal(errorOf(invalid).code, 'invalid_arguments', JSON.stringify(invalid))
      const moved = await peer.tool('desktop_action', { frame, actions: [{ type: 'move', x: Math.floor(width / 2), y: Math.floor(height / 2) }] })
      if (ready) assert.equal(resultOf(moved).performed, 1, JSON.stringify(moved))
      else assert.equal(errorOf(moved).code, reason, JSON.stringify(moved))
    } else if (!windows && ['screen_recording_required', 'screen_recording_and_accessibility_required'].includes(reason)) {
      assert.equal(errorOf(await peer.tool('desktop_screenshot', {})).code, reason)
    } else {
      assert(['no_interactive_desktop', 'disconnected', 'locked', 'secure_desktop'].includes(reason), JSON.stringify(status.result))
    }
    await driver.menuCommand('Desktop control>Off')
    await until(async () => (await peer.tool('desktop_status', {})).result?.reason === 'off', 'desktop control off')
    assert.equal(errorOf(await peer.tool('desktop_screenshot', {})).code, 'desktop_off')
    assert.equal(errorOf(await peer.tool('desktop_annotate', { marks: [] })).code, 'desktop_off')
    await driver.menuCommand('Desktop control>Selected windows')
    await driver.dialog()
    await driver.press('Continue')
    await until(async () => (await peer.tool('desktop_status', {})).result?.mode === 'selected', 'selected windows only')
    assert.equal(errorOf(await peer.tool('desktop_annotate', { marks: [] })).code, 'window_required')
    await driver.menuCommand('Desktop control>Entire desktop')
    await driver.dialog()
    await driver.press('Share')
    await until(async () => (await peer.tool('desktop_status', {})).result?.mode === 'all', 'entire desktop')
  })

  await step('Pause: foreground exec moves to the background, the connection closes, new work waits', async () => {
    const marker = join(agent, 'paused-finished')
    const before = peer.connections.length
    const connection = peer.current
    const call = peer.tool('exec', { command: windows ? `Start-Sleep -Seconds 6; Set-Content -LiteralPath '${marker}' done; Write-Output finished` : `sleep 6; echo done > '${marker}'; echo finished`, timeout: 600 }, { programmatic: true, backgroundExecId: 'paused-exec', completionCapability: 'synthetic-pause-grant' })
    await until(() => peer.framesOf('remote_exec_started').length > 0 || existsSync(join(agent, '.temp', 'exec')), 'exec started')
    await new Promise(done => setTimeout(done, 1000))
    await driver.menuCommand('Pause')
    const reply = await call
    assert.equal(reply.type, 'tool_call_response')
    assert.equal(resultOf(reply).status, 'running', JSON.stringify(reply))
    await until(() => connection.closed, 'pause close')
    assert.deepEqual(connection.closed, { code: 1000, reason: 'Paused on this computer' })
    await waitLine("Paused — Agents can't use this computer", 'paused line')
    assert((await menu()).includes('Resume'))
    await until(() => existsSync(marker), 'the background command finishes while paused')
    await new Promise(done => setTimeout(done, 1500))
    assert.equal(peer.connections.length, before, 'no reconnect while paused')
    assert(!peer.framesOf('session_event').some(frame => frame.execId === 'paused-exec'))
  })

  await step('Pause survives a restart; Resume delivers the completion', async () => {
    await quitApp()
    const before = peer.connections.length
    await startApp()
    await waitLine("Paused — Agents can't use this computer", 'still paused')
    await new Promise(done => setTimeout(done, 2000))
    assert.equal(peer.connections.length, before)
    await driver.menuCommand('Resume')
    await registered(before)
    const event = await until(() => peer.framesOf('session_event').find(frame => frame.execId === 'paused-exec'), 'completion after resume')
    assert.equal(event.completionCapability, 'synthetic-pause-grant')
  })

  await step('local Stop says it was stopped on this computer', async () => {
    const reply = await peer.tool('exec', { command: windows ? 'Start-Sleep -Seconds 300' : 'sleep 300', timeout: 1 }, { programmatic: true, backgroundExecId: 'local-stop', completionCapability: 'synthetic-stop-grant' })
    assert.equal(resultOf(reply).status, 'running', JSON.stringify(reply))
    const items = await menu()
    assert.equal(items.find(item => item.startsWith('Running')), 'Running (1)')
    const row = items.find(item => (windows ? /^Start-Sleep -Seconds 300 — main · / : /^sleep 300 — main · /).test(item))
    assert(row, JSON.stringify(items))
    await driver.menuCommand(row + '>Stop')
    const dialog = await driver.dialog()
    assert(dialog.texts.includes('Stop this command?'))
    await driver.press('Stop')
    const event = await until(() => peer.framesOf('session_event').find(frame => frame.execId === 'local-stop'), 'local stop completion')
    assert(event.message.includes('Stopped on this computer'), event.message)
  })

  await step('single instance: further starts forward or exit', async () => {
    driver.start(['--background'], env)
    driver.start([], env)
    await new Promise(done => setTimeout(done, 4000))
    assert.equal((await running()).length, 1)
  })

  await step('background exec survives Quit and completes after restart with its original grant', async () => {
    const release = join(agent, 'release-after-quit')
    const reply = await peer.tool('exec', { command: windows ? `while (-not (Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 100 }; Write-Output survived` : `while [ ! -f '${release}' ]; do sleep .1; done; echo survived`, timeout: 1 }, { programmatic: true, backgroundExecId: 'survives-quit', completionCapability: 'synthetic-quit-grant' })
    assert.equal(resultOf(reply).status, 'running', JSON.stringify(reply))
    await driver.menuCommand('Quit Foxwarm Node')
    const dialog = await driver.dialog()
    assert(dialog.texts.includes('Quit Foxwarm Node?'))
    await driver.press('Quit')
    await until(async () => (await running()).length === 0, 'quit')
    await writeFile(release, 'go')
    const before = peer.connections.length
    await startApp()
    await registered(before)
    const event = await until(() => peer.framesOf('session_event').find(frame => frame.execId === 'survives-quit'), 'completion after restart')
    assert.equal(event.completionCapability, 'synthetic-quit-grant')
    assert.equal(peer.framesOf('session_event').filter(frame => frame.execId === 'survives-quit').length >= 1, true)
  })

  await step('Main stopped: Connecting, then Can\'t reach with the error class; back when Main returns', async () => {
    const port = peer.port
    await peer.stop()
    await waitLine(new RegExp(`^Can't reach ${host().replace(/[.]/g, '\\.')} — retrying \\(connection refused\\)$`), 'unreachable', 120000)
    const before = peer.connections.length
    await peer.start(port)
    // The backoff may reconnect first; then the menu no longer offers Retry now.
    await driver.menuCommand('Retry now').catch(error => { if (!/Menu item not found/.test(error.message)) throw error })
    await registered(before)
    await waitLine(`Connected to ${host()} as app-smoke`, 'reconnected')
  })

  await step('replaced by another client: In use on another computer, Reconnect here', async () => {
    const before = peer.connections.length
    peer.close(1000, 'Node connection replaced')
    await waitLine('In use on another computer', 'elsewhere')
    await new Promise(done => setTimeout(done, 3000))
    assert.equal(peer.connections.length, before, 'no automatic reconnect')
    await driver.menuCommand('Reconnect here')
    await registered(before)
  })

  await step('removed at Main: Removed, and a new pairing code replaces the connection', async () => {
    peer.issue('app-smoke', 'synthetic-app-second')
    peer.close(1000, 'Node credentials removed')
    await waitLine('Removed from Foxwarm', 'removed')
    const before = peer.connections.length
    await driver.openLink(pairingLink(peer.url, 'app-smoke', 'synthetic-app-second'), env)
    const dialog = await driver.dialog()
    // The body paragraphs are one TaskDialog content text.
    assert(dialog.texts.some(text => text.includes(`This replaces the current connection to ${host()} as app-smoke.`)), JSON.stringify(dialog))
    await driver.press('Connect')
    await registered(before)
    await waitLine(`Connected to ${host()} as app-smoke`, 'repaired')
  })

  await step('incompatible Main: Update needed', async () => {
    peer.incompatible = true
    peer.close(1000, 'restart')
    await waitLine(`Update needed for ${host()}`, 'incompatible')
    assert((await menu()).includes('Download update'))
    peer.incompatible = false
    await quitApp()
    await startApp()
    await waitLine(`Connected to ${host()} as app-smoke`, 'compatible again')
  })

  if (capabilities.installerUpgrade)
    await step('upgrade over the running app keeps the connection', async () => {
      await driver.install(options.package)
      assert.equal((await running()).length, 0, 'setup stopped the running app')
      const before = peer.connections.length
      await startApp()
      await registered(before)
    })

  if (capabilities.exitSwitch)
    await step('--exit drains and returns 0', async () => {
      assert.equal(await driver.exit(), 0)
      assert.equal((await running()).length, 0)
      assert.equal(await driver.exit(), 0, 'nothing running is success')
    })

  await step('Forget returns to Not connected; the menu in Chinese', async () => {
    // Without --exit (macOS), the running English instance quits first.
    if (!capabilities.exitSwitch && (await running()).length) await quitApp()
    await startApp(['--background'], environment('zh-CN'))
    await waitLine(`已作为 app-smoke 连接到 ${host()}`, 'Chinese connected line')
    await driver.menuCommand('忘记此连接…')
    const dialog = await driver.dialog()
    assert(dialog.texts.includes(`忘记与 ${host()} 的连接？`), JSON.stringify(dialog))
    await driver.press('忘记')
    await waitLine('未连接', 'forgotten')
    const items = await menu()
    assert.deepEqual(items.slice(1, 3), ['粘贴配对码', '如何连接…'])
    assert(!existsSync(join(appDir, 'state', windows ? 'credential.bin' : 'credential.json')))
    assert(existsSync(join(agent, 'ordinary é🙂.txt')), 'Agent files are kept')
    await driver.menuCommand('退出 Foxwarm Node')
    await until(async () => (await running()).length === 0, 'quit')
  })

  if (capabilities.launchAgent)
    await step('LaunchAgent: launchd starts the app, restarts it after a crash, not after Quit', async () => {
      // The app wrote the plist at the first pairing and rewrites it at start when it differs
      // (the Chinese run passed its language on); an English start puts English back. The test
      // then loads it into the GUI domain under its own label, as launchd does at login.
      await startApp(['--background'])
      await until(async () => (await readFile(driver.plist, 'utf8')).includes('<string>en</string>'), 'the plist follows this start')
      await quitApp()
      assert((await driver.loginStart()).enabled, 'Start at login is still on after Forget')
      await driver.bootstrap()
      const first = await until(async () => (await driver.job()).pid, 'launchd started the app')
      assert.equal((await running()).length, 1)
      assert.equal((await running())[0].commandLine, `${driver.executable} --background`)
      process.kill(first, 'SIGKILL')
      const second = await until(async () => { const { pid } = await driver.job(); return pid && pid !== first && pid }, 'KeepAlive restarted the crashed app', 60000)
      await until(async () => (await running()).length === 1, 'restarted instance runs')
      await quitApp()
      await new Promise(done => setTimeout(done, 15000))
      assert.equal((await running()).length, 0, 'no restart after Quit')
      const job = await driver.job()
      assert.equal(job.loaded, true)
      assert.equal(job.pid, 0)
      await driver.bootout()
      assert.equal((await driver.job()).loaded, false)
      evidence.launchAgent = { label: driver.label, first, second }
    })

  await step('uninstall leaves no registration behind', async () => {
    if (!windows) await startApp(['--background'])
    await driver.uninstall()
    const leftovers = await driver.leftovers()
    for (const [name, value] of Object.entries(leftovers)) assert(!value, `${name} left behind: ${JSON.stringify(leftovers)}`)
    if (!windows) assert(existsSync(join(agent, 'ordinary é🙂.txt')), 'Agent files are kept')
  })
  evidence.result = 'passed'
} catch (error) {
  evidence.result = 'failed'
  evidence.error = String(error?.stack ?? error)
  try { evidence.lastMenu = await driver.menu() } catch {}
  process.exitCode = 1
} finally {
  await driver.cleanup().catch(() => {})
  await peer.stop().catch(() => {})
  try {
    evidence.logs = {}
    for (const file of await import('node:fs/promises').then(fs => fs.readdir(join(appDir, 'logs')).catch(() => [])))
      evidence.logs[file] = (await readFile(join(appDir, 'logs', file), 'utf8')).split('\n').slice(-200).join('\n')
  } catch {}
  const report = JSON.stringify(evidence, null, 2)
  if (options.report) await writeFile(options.report, report)
  console.log(report)
  if (!options.root) await rm(root, { recursive: true, force: true }).catch(() => {})
}
