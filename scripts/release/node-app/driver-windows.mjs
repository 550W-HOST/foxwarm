// The Windows driver of the Foxwarm Node qualification: the per-user setup, ShellExecute of
// links (the browser's path), UI Automation of the menu and TaskDialogs, processes and the
// per-user registrations the installer owns.
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
const schemeKey = 'HKCU:\\Software\\Classes\\foxwarm-node'
const runKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'

export const capabilities = { installerUpgrade: true, exitSwitch: true, launchAgent: false, uiaMenu: true, desktop: true }

async function run(file, args, { env = process.env, timeout = 120000, check = true } = {}) {
  const child = spawn(file, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let output = '', error = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', bytes => { output += bytes })
  child.stderr.on('data', bytes => { error += bytes })
  const timer = setTimeout(() => child.kill(), timeout)
  const [code] = await once(child, 'exit')
  clearTimeout(timer)
  if (check && code !== 0) throw new Error(`${file} ${args.join(' ')} exited ${code}: ${error || output}`)
  return { code, output, error }
}

function ps(command, options) {
  return run(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ' + command], options)
}

const quote = value => "'" + String(value).replaceAll("'", "''") + "'"

async function ui(command, path = '', timeout = 20) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'windows-ui.ps1'), '-Command', command, '-TimeoutSeconds', String(timeout)]
  if (path) args.push('-Path', path)
  const { output } = await run(powershell, args, { timeout: (timeout + 30) * 1000 })
  return JSON.parse(output.trim())
}

export class Driver {
  constructor(root) {
    this.root = root
    this.directory = join(root, 'Programs', 'Foxwarm Node 测试')
    this.executable = join(this.directory, 'FoxwarmNode.exe')
  }

  async install(setup) {
    const log = join(this.root, 'setup-' + Date.now() + '.log')
    const { code } = await run(setup, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', `/DIR=${this.directory}`, `/LOG=${log}`], { check: false, timeout: 300000 })
    if (code !== 0) throw new Error(`Setup exited ${code}; see ${log}`)
    return log
  }

  async registrations() {
    const { output } = await ps(`$scheme = (Get-ItemProperty -LiteralPath ${quote(schemeKey + '\\shell\\open\\command')} -ErrorAction SilentlyContinue).'(default)'; $protocol = (Get-ItemProperty -LiteralPath ${quote(schemeKey)} -ErrorAction SilentlyContinue).'URL Protocol'; $run = (Get-ItemProperty -LiteralPath ${quote(runKey)} -ErrorAction SilentlyContinue).FoxwarmNode; ConvertTo-Json -Compress @{ scheme = $scheme; protocol = $protocol; run = $run; schemeKey = (Test-Path -LiteralPath ${quote(schemeKey)}) }`)
    return JSON.parse(output.trim())
  }

  // Starts the installed executable directly with a per-launch environment.
  start(args, env) {
    const child = spawn(this.executable, args, { env, stdio: 'ignore', detached: true, windowsHide: false })
    child.unref()
    return child
  }

  // ShellExecute of the link, as a browser hands it to the OS. The environment reaches the app
  // only when the link starts it.
  async openLink(url, env) {
    await ps(`Start-Process -FilePath ${quote(url)}`, { env })
  }

  menu() { return ui('menu') }
  menuCommand(path) { return ui('invoke', path) }
  dialog(timeout = 20) { return ui('dialog', '', timeout) }
  press(button) { return ui('press', button) }
  async noDialog(seconds) { return (await ui('no-dialog', '', seconds)).dialogs === 0 }

  async exit() { return (await run(this.executable, ['--exit'], { check: false, timeout: 90000 })).code }

  // Processes of the installed executable with their command lines.
  async processes() {
    const { output } = await ps(`ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq ${quote(this.executable)} } | ForEach-Object { @{ pid = $_.ProcessId; commandLine = $_.CommandLine } })`)
    const text = output.trim()
    return text ? JSON.parse(text) : []
  }

  async loginStart() {
    const { run: value } = await this.registrations()
    return { enabled: Boolean(value), loaded: (await this.processes()).length > 0 }
  }

  async uninstall() {
    const uninstaller = join(this.directory, 'unins000.exe')
    if (!existsSync(uninstaller)) return false
    await run(uninstaller, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { timeout: 300000 })
    const end = Date.now() + 20000
    while (existsSync(uninstaller) && Date.now() < end) await new Promise(done => setTimeout(done, 200))
    return true
  }

  async leftovers() {
    const registrations = await this.registrations()
    return {
      schemeKey: registrations.schemeKey,
      runValue: Boolean(registrations.run),
      programFiles: existsSync(this.executable),
      processes: (await this.processes()).length,
    }
  }

  // Removes registrations this run created if a failure left them, but only when they point at
  // this run's installation.
  async cleanup() {
    try { await this.exit() } catch {}
    try { await this.uninstall() } catch {}
    const registrations = await this.registrations().catch(() => ({}))
    if (registrations.scheme?.includes(this.directory)) await ps(`Remove-Item -LiteralPath ${quote(schemeKey)} -Recurse -Force`, { check: false })
    if (registrations.run?.includes(this.directory)) await ps(`Remove-ItemProperty -LiteralPath ${quote(runKey)} -Name FoxwarmNode -Force`, { check: false })
  }

  // A file's Mark of the Web, for the download checks.
  zone(file) {
    try { return execFileSync(powershell, ['-NoProfile', '-Command', `Get-Content -LiteralPath ${quote(file)} -Stream Zone.Identifier -ErrorAction Stop`], { encoding: 'utf8' }) } catch { return null }
  }
}
