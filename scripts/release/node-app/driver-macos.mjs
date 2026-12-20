// The macOS driver of the Foxwarm Node qualification: the extracted bundle registered with
// LaunchServices, `open <link>` (the browser's path, delivered as a GetURL Apple Event), the
// status item's menu and the NSAlert dialogs through the Accessibility API (System Events,
// which the hosted runner allows for osascript), processes and the owned LaunchAgent.
import { spawn, execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
const bundleName = 'Foxwarm Node.app'

export const capabilities = { installerUpgrade: false, exitSwitch: false, launchAgent: true, uiaMenu: true }

// The label NodeAppLaunchAgent derives from FOXWARM_NODE_APP_DIR, so a run never touches the
// user's own net.foxwarm.node agent.
export function launchAgentLabel(appDir) {
  return 'net.foxwarm.node.test-' + createHash('sha256').update(appDir, 'utf8').digest('hex').slice(0, 8)
}

// System Events over the app's process (by pid). The script receives the process as `app`
// and its arguments as `argv`; it returns a JSON-serializable value.
async function accessibility(pid, body, ...args) {
  const script = `function run(argv) {
    const events = Application('System Events')
    const matches = events.processes.whose({ unixId: Number(argv[0]) })
    if (matches.length === 0) throw new Error('Foxwarm Node is not running')
    const app = matches[0]
    argv = argv.slice(1)
    const result = (() => { ${body} })()
    return JSON.stringify(result === undefined ? null : result)
  }`
  // A process that has just started isn't in System Events, or has no status item, until
  // NSApplication has finished launching; those two answers are retried briefly.
  const end = Date.now() + 20_000
  for (;;) {
    try {
      const { stdout } = await exec('osascript', ['-l', 'JavaScript', '-e', script, String(pid), ...args.map(String)], { timeout: 60_000, maxBuffer: 16 << 20 })
      return JSON.parse(stdout)
    } catch (error) {
      if (Date.now() > end || !/Foxwarm Node is not running|No Foxwarm Node status item/.test(String(error.stderr ?? error.message))) throw error
      await new Promise(done => setTimeout(done, 500))
    }
  }
}

// The status item: the menu-bar item whose description is the app's tooltip.
const STATUS_ITEM = `
    const bars = app.menuBars()
    let item = null, fallback = null
    for (const bar of bars) for (const candidate of bar.menuBarItems()) {
      fallback = candidate
      for (const read of ['description', 'name', 'title', 'help']) {
        let text = ''
        try { text = candidate[read]() || '' } catch (error) {}
        if (String(text).startsWith('Foxwarm Node')) item = candidate
      }
    }
    // An accessory app has no app menu: its only menu-bar item is the status item.
    item = item || fallback
    if (!item) throw new Error('No Foxwarm Node status item')
    item.click()
    delay(0.3)
    // A click that closed a menu left open (or a notice popover) shows nothing: open it again.
    if (item.menus[0].menuItems().length === 0) {
      events.keyCode(53)
      delay(0.3)
      item.click()
      delay(0.3)
    }
    const menu = item.menus[0]`
const CLOSE_MENU = 'events.keyCode(53)'
const ITEM_TEXT = `entry => {
      const name = entry.name() || ''
      if (!name) return '-'
      return entry.enabled() ? name : '[' + name + ']'
    }`

export class Driver {
  constructor(root) {
    this.root = root
    this.applications = join(root, 'Applications 测试')
    this.app = join(this.applications, bundleName)
    this.executable = join(this.app, 'Contents/MacOS/FoxwarmNode')
    this.appDir = join(root, 'data')
    this.label = launchAgentLabel(this.appDir)
    this.plist = join(this.appDir, 'LaunchAgents', this.label + '.plist')
    this.started = Date.now()
  }

  // Extracts the zip as a user would and registers the bundle with LaunchServices, which a
  // first open from the final location also does.
  async install(zip) {
    await rm(this.applications, { recursive: true, force: true })
    await mkdir(this.applications, { recursive: true })
    await exec('ditto', ['-x', '-k', zip, this.applications])
    await exec(lsregister, ['-f', '-R', this.app])
    return this.app
  }

  // LaunchServices' own record of the bundle, for diagnostics when the handler isn't it.
  async launchServicesRecord() {
    const { stdout } = await exec(lsregister, ['-dump'], { maxBuffer: 256 << 20 }).catch(error => ({ stdout: String(error.stdout ?? '') }))
    return stdout.split(/\n-{20,}\n/).filter(block => block.includes('net.foxwarm.node') || block.includes('foxwarm-node')).join('\n----\n').slice(0, 20000)
  }

  // Where LaunchServices sends foxwarm-node links, and the bundle's own declaration.
  async registrations() {
    const { stdout } = await exec('osascript', ['-l', 'JavaScript', '-e', `ObjC.import('AppKit')
      const url = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString('foxwarm-node://pair'))
      url.isNil() ? '' : url.path.js`])
    // LaunchServices returns the decomposed (NFD) form of non-ASCII paths.
    return { scheme: stdout.trim().normalize('NFC'), loginStart: existsSync(this.plist) }
  }

  // The bundle executable with a per-launch environment. A process started this way checks in
  // with LaunchServices like any app, so later links and reopen events reach it.
  start(args, env) {
    const child = spawn(this.executable, args, { env, stdio: 'ignore', detached: true })
    child.unref()
    return child
  }

  // `open <link>` delivers the GetURL Apple Event to the running app. LaunchServices doesn't
  // pass the caller's environment to an app it launches, so an owned instance is started
  // first when none runs.
  async openLink(url, env) {
    if ((await this.appProcesses()).length === 0) {
      this.start(['--background'], env)
      const end = Date.now() + 30_000
      while ((await this.appProcesses()).length === 0 && Date.now() < end) await new Promise(done => setTimeout(done, 200))
      await new Promise(done => setTimeout(done, 1500))
    }
    await exec('open', [url])
  }

  async pid() {
    const [first] = await this.appProcesses()
    if (!first) throw new Error('Foxwarm Node is not running')
    return first.pid
  }

  async menu() {
    return await accessibility(await this.pid(), `${STATUS_ITEM}
    const items = menu.menuItems().map(${ITEM_TEXT})
    ${CLOSE_MENU}
    if (items.length === 0) throw new Error('No Foxwarm Node status item menu')
    return items`)
  }

  // 'Item', or 'Row>Child' for an item of a submenu (a running command's Stop, More's items).
  async menuCommand(path) {
    return await accessibility(await this.pid(), `${STATUS_ITEM}
    const parts = argv[0].split('>')
    let current = menu
    for (let index = 0; index < parts.length; index++) {
      const found = current.menuItems().find(entry => (entry.name() || '') === parts[index])
      if (!found) { ${CLOSE_MENU}; throw new Error('Menu item not found: ' + parts[index]) }
      if (index === parts.length - 1) { found.click(); return true }
      found.click()
      delay(0.3)
      current = found.menus[0]
    }`, path)
  }

  // The frontmost NSAlert of the app: its texts (paragraphs split as the dialog lists them)
  // and button titles.
  async dialog(timeout = 20) {
    const end = Date.now() + timeout * 1000
    let last
    while (Date.now() < end) {
      try {
        const found = await accessibility(await this.pid(), `
          const windows = app.windows().filter(window => window.buttons().length > 0)
          if (windows.length === 0) return null
          const window = windows[0]
          const texts = []
          for (const text of window.staticTexts()) {
            const value = text.value() || ''
            for (const part of String(value).split('\\n\\n')) if (part.trim()) texts.push(part.trim())
          }
          return { title: app.displayedName(), texts, buttons: window.buttons().map(button => button.name() || '').filter(Boolean) }`)
        if (found) return found
      } catch (error) { last = error }
      await new Promise(done => setTimeout(done, 300))
    }
    throw new Error('No dialog' + (last ? ': ' + last.message : ''))
  }

  async press(name) {
    return await accessibility(await this.pid(), `
      for (const window of app.windows()) {
        const button = window.buttons().find(candidate => candidate.name() === argv[0])
        if (button) { button.click(); return true }
      }
      throw new Error('No button ' + argv[0])`, name)
  }

  async noDialog(seconds) {
    try { await this.dialog(seconds); return false } catch { return true }
  }

  async exit() { throw new Error('macOS has no --exit request; use Quit') }

  async appProcesses() {
    // A UTF-8 locale, so ps prints the non-ASCII installation path instead of escaping it.
    const { stdout } = await exec('ps', ['-axww', '-o', 'pid=,args='], { maxBuffer: 16 << 20, env: { ...process.env, LC_ALL: 'en_US.UTF-8' } })
    return stdout.split('\n').map(line => line.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean)
      // Processes LaunchServices started carry the decomposed (NFD) path.
      .map(([, pid, commandLine]) => ({ pid: Number(pid), commandLine: commandLine.normalize('NFC') }))
      .filter(row => row.commandLine === this.executable || row.commandLine.startsWith(this.executable + ' '))
  }

  // App processes, without the short-lived same-executable helpers of the core.
  async processes() {
    return (await this.appProcesses()).filter(row => !/ --(?:exec-|code-helper|local-trigger-helper)/.test(row.commandLine))
  }

  async job() {
    const { uid } = process.getuid ? { uid: process.getuid() } : { uid: 0 }
    try {
      const { stdout } = await exec('launchctl', ['print', `gui/${uid}/${this.label}`])
      const pid = stdout.match(/^\s*pid = (\d+)/m)
      return { loaded: true, pid: pid ? Number(pid[1]) : 0 }
    } catch {
      return { loaded: false, pid: 0 }
    }
  }

  async loginStart() {
    return { enabled: existsSync(this.plist), loaded: (await this.job()).loaded }
  }

  async bootstrap() { await exec('launchctl', ['bootstrap', `gui/${process.getuid()}`, this.plist]) }
  async bootout() { await exec('launchctl', ['bootout', `gui/${process.getuid()}/${this.label}`]).catch(() => {}) }

  // Uninstall Foxwarm Node… from the menu: confirmation, the optional connection question
  // (kept by default in this driver's answer), then the app moves itself to the Trash and quits.
  async uninstall({ removeConnection = true } = {}) {
    if ((await this.processes()).length === 0) return false
    await this.menuCommand('More>Uninstall Foxwarm Node…')
    await this.dialog()
    await this.press('Uninstall')
    const end = Date.now() + 60_000
    while (Date.now() < end) {
      if ((await this.processes()).length === 0) return true
      try {
        const dialog = await this.dialog(1)
        if (dialog.buttons.includes('Remove')) await this.press(removeConnection ? 'Remove' : 'Keep')
      } catch {}
    }
    throw new Error('Uninstall did not finish')
  }

  async leftovers() {
    const registrations = await this.registrations()
    return {
      schemeHandler: registrations.scheme === this.app,
      launchAgent: registrations.loginStart,
      launchAgentLoaded: (await this.job()).loaded,
      bundle: existsSync(this.app),
      processes: (await this.appProcesses()).length,
    }
  }

  // Removes what this run created if a failure left it: the app processes, the owned
  // LaunchAgent job, the LaunchServices registration and bundles this run moved to the Trash.
  async cleanup() {
    await this.bootout()
    for (const row of await this.appProcesses()) try { process.kill(row.pid, 'SIGKILL') } catch {}
    if (existsSync(this.app)) await exec(lsregister, ['-u', this.app]).catch(() => {})
    const trash = join(homedir(), '.Trash')
    for (const name of existsSync(trash) ? readdirSync(trash) : []) {
      const file = join(trash, name)
      if (!name.startsWith('Foxwarm Node') || !name.endsWith('.app')) continue
      try {
        if (statSync(file).ctimeMs < this.started) continue
        const { stdout } = await exec('plutil', ['-extract', 'CFBundleIdentifier', 'raw', join(file, 'Contents/Info.plist')])
        if (stdout.trim() !== 'net.foxwarm.node') continue
        await exec(lsregister, ['-u', file]).catch(() => {})
        await rm(file, { recursive: true, force: true })
      } catch {}
    }
  }
}

export async function waitExit(child) { if (child.exitCode === null) await once(child, 'exit') }
