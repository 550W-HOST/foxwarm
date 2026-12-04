import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const sourcePath = new URL('../src/nodeSetupPlatforms.ts', import.meta.url).pathname
const bundle = await build({ entryPoints: [sourcePath], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
const { NODE_SETUP_PLATFORMS, detectNodeSetupPlatform, nodeSetupPlatform, nodeSetupFromLaunch, nodeLaunchMethod } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

test('the device platform is preselected, with Linux for everything else', () => {
  const cases = [
    [{ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131', platform: 'Win32' }, 'windows'],
    [{ userAgentData: { platform: 'Windows' }, userAgent: '' }, 'windows'],
    [{ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605', platform: 'MacIntel', maxTouchPoints: 0 }, 'macos'],
    [{ userAgentData: { platform: 'macOS' }, userAgent: '' }, 'macos'],
    [{ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/131 Mobile', platform: 'Linux armv8l' }, 'android'],
    [{ userAgentData: { platform: 'Android' }, userAgent: '' }, 'android'],
    [{ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131', platform: 'Linux x86_64' }, 'linux'],
    [{ userAgent: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/131', userAgentData: { platform: 'Chrome OS' } }, 'linux'],
    // iPadOS presents itself as a Mac with touch; iPhone and unknown systems fall back to Linux.
    [{ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605', platform: 'MacIntel', maxTouchPoints: 5 }, 'linux'],
    [{ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604', platform: 'iPhone' }, 'linux'],
    [{ userAgent: 'Mozilla/5.0 (X11; FreeBSD amd64) Firefox/133', platform: 'FreeBSD amd64' }, 'linux'],
    [{}, 'linux'],
    [undefined, 'linux'],
  ]
  for (const [source, expected] of cases) assert.equal(detectNodeSetupPlatform(source), expected, JSON.stringify(source))
})

test('platforms are ordered method lists with the recommended method first', () => {
  assert.deepEqual(NODE_SETUP_PLATFORMS.map(platform => platform.id), ['windows', 'macos', 'linux', 'android', 'browser'])
  const shape = Object.fromEntries(NODE_SETUP_PLATFORMS.map(platform => [platform.id, platform.methods.map(method => `${method.id}:${method.kind}`)]))
  assert.deepEqual(shape, {
    windows: ['windowsApp:app', 'windows:windows', 'windowsShell:windowsShell'],
    macos: ['macosApp:app', 'macos:bareMetal', 'macosInteractive:interactive'],
    linux: ['bareMetal:bareMetal', 'interactive:interactive', 'docker:docker', 'shell:shell'],
    android: ['android:android'],
    browser: ['browser:browser'],
  })
  const ids = NODE_SETUP_PLATFORMS.flatMap(platform => platform.methods.map(method => method.id))
  assert.equal(new Set(ids).size, ids.length, 'method IDs are unique across platforms')
})

test('launcher options follow what each platform supports', () => {
  const options = id => Object.fromEntries(nodeSetupPlatform(id).methods.map(method => [method.id, [...method.options]]))
  assert.deepEqual(options('linux'), { bareMetal: ['systemd'], interactive: [], docker: ['compose'], shell: [] })
  assert.deepEqual(options('macos'), { macosApp: [], macos: ['background'], macosInteractive: [] }, 'macOS has no systemd')
  assert.deepEqual(options('windows'), { windowsApp: [], windows: [], windowsShell: [] })
})

test('macOS and Linux CLI use their own Main commands and default directories', () => {
  const commands = Object.fromEntries(NODE_SETUP_PLATFORMS.flatMap(platform => platform.methods.map(method => [method.id, method.command])))
  assert.deepEqual(commands, {
    windowsApp: 'app', windows: 'windows', windowsShell: 'windowsShell', macosApp: 'app', macos: 'macos', macosInteractive: 'interactive',
    bareMetal: 'bareMetal', interactive: 'interactive', docker: 'docker', shell: 'shell', android: 'android', browser: 'browser',
  })
})

test('an existing Node preselects the platform and method of its launch facts, and each method maps back', () => {
  const cases = [
    [{ method: 'app', platform: 'win32' }, false, 'windows', 'windowsApp', 'app'],
    [{ method: 'app', platform: 'darwin' }, false, 'macos', 'macosApp', 'app'],
    [{ method: 'windows', platform: 'win32' }, false, 'windows', 'windows', 'windows'],
    [{ method: 'windowsShell', platform: 'win32' }, true, 'windows', 'windowsShell', 'windowsShell'],
    [{ method: 'bareMetal', platform: 'darwin' }, false, 'macos', 'macos', 'bareMetal'],
    [{ method: 'bareMetalBackground', platform: 'darwin' }, false, 'macos', 'macos', 'bareMetalBackground'],
    [{ method: 'bareMetalBackground', platform: 'linux' }, false, 'linux', 'bareMetal', 'bareMetalBackground'],
    [{ method: 'bareMetalInstall', platform: 'linux' }, false, 'linux', 'bareMetal', 'bareMetalInstall'],
    [{ method: 'interactive', platform: 'darwin' }, false, 'macos', 'macosInteractive', 'interactive'],
    [{ method: 'interactive', platform: 'linux' }, false, 'linux', 'interactive', 'interactive'],
    [{ method: 'docker', platform: 'linux' }, false, 'linux', 'docker', 'docker'],
    [{ method: 'shell', platform: 'posix' }, true, 'linux', 'shell', 'shell'],
    // Without launch facts, Main assumes the Linux CLI, or the Linux Shell for a Shell Node.
    [undefined, false, 'linux', 'bareMetal', 'bareMetal'],
    [undefined, true, 'linux', 'shell', 'shell'],
  ]
  for (const [launch, shell, platform, method, launchMethod] of cases) {
    const setup = nodeSetupFromLaunch(launch, shell)
    assert.equal(setup.platform, platform, JSON.stringify(launch))
    assert.equal(setup.method, method, JSON.stringify(launch))
    const choice = nodeSetupPlatform(setup.platform).methods.find(item => item.id === setup.method)
    assert.ok(choice, `${setup.method} is offered under ${setup.platform}`)
    assert.equal(nodeLaunchMethod(choice, setup), launchMethod)
  }
  // Android and Browser can't take over an existing Node.
  for (const id of ['android', 'browser']) assert.equal(nodeLaunchMethod(nodeSetupPlatform(id).methods[0], { systemd: false, background: false }), null)
  // macOS has no systemd: only the background option applies there.
  const macos = nodeSetupPlatform('macos').methods.find(item => item.id === 'macos')
  assert.equal(nodeLaunchMethod(macos, { systemd: true, background: false }), 'bareMetal')
})
