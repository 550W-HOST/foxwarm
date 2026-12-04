#!/usr/bin/env node
// Builds Foxwarm Node for macOS (NativeAOT, Apple SDK bundle with its ad-hoc signature),
// checks the bundle and zips it with ditto, which keeps the signature, modes and extended
// attributes. Runs on macOS with the .NET macos workload; the CI job pins both.
//
//   node scripts/release/node-app/package-macos.mjs --output DIR/foxwarm-node-osx-arm64-latest-v3.zip
//     [--rid osx-arm64|osx-x64] [--build N] [--summary FILE] [--bundle-copy DIR]
//
// --build is the monotonic build number (default: the commit time in seconds). osx-x64 is
// for OS-integration checks on Intel test machines only; the product is osx-arm64.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = path.resolve(fileURLToPath(import.meta.url), '../../../..')
const project = 'dotnet/Foxwarm.NodeApp.Mac'
const bundleName = 'Foxwarm Node.app'
// The downloads Worker's asset limit (design 4.3); the CLI packages enforce the same ceiling.
export const SIZE_CEILING = 26_214_400
const REQUIRED = ['MonoBundle/libfoxwarm-pty.dylib', 'MonoBundle/foxwarm-pty-helper', 'MonoBundle/browser-host.bundle.cjs',
  'Resources/Foxwarm.icns', 'Resources/LICENSE.txt', 'Resources/en.lproj/InfoPlist.strings', 'Resources/zh-Hans.lproj/InfoPlist.strings',
  ...['dotnet', 'aspnetcore'].flatMap(prefix => [`Resources/notices/${prefix}-LICENSE.txt`, `Resources/notices/${prefix}-NOTICES.txt`])]
// The purpose lines of macOS's privacy prompts for what commands run by the app may touch, in
// Info.plist and in every localization.
export const PRIVACY_PURPOSE_KEYS = ['NSDocumentsFolderUsageDescription', 'NSDesktopFolderUsageDescription', 'NSDownloadsFolderUsageDescription',
  'NSRemovableVolumesUsageDescription', 'NSNetworkVolumesUsageDescription', 'NSAppleEventsUsageDescription']
export const LOCALIZATIONS = ['en', 'zh-Hans']

const run = (command, args, options = {}) => execFileSync(command, args, { cwd: root, stdio: 'inherit', ...options })
const capture = (command, args) => execFileSync(command, args, { cwd: root, encoding: 'utf8', maxBuffer: 16 << 20 }).trim()

// Every load command must name a system library or a bundled .NET runtime library, and no
// bundled native may depend on the build machine's Homebrew.
const SYSTEM_LIBRARY = /^\/(?:usr\/lib|System\/Library)\//
const RUNTIME_LIBRARY = /^@(?:rpath|executable_path|loader_path)\/(?:.*\/)?libSystem\.[A-Za-z.]+\.dylib$/
export function unexpectedLibraries(otoolOutput) {
  return otoolOutput.split('\n').filter(line => /^\s/.test(line)).map(line => line.trim().replace(/ \(compatibility version .*\)$/, ''))
    .filter(name => name && !SYSTEM_LIBRARY.test(name) && !RUNTIME_LIBRARY.test(name))
}

export function checkBundle(app, { version, build, rid }) {
  const plist = key => capture('plutil', ['-extract', key, 'raw', path.join(app, 'Contents/Info.plist')])
  const expect = (actual, expected, what) => { if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`) }
  expect(plist('CFBundleIdentifier'), 'net.foxwarm.node', 'CFBundleIdentifier')
  expect(plist('CFBundleName'), 'Foxwarm Node', 'CFBundleName')
  expect(plist('LSUIElement'), 'true', 'LSUIElement')
  expect(plist('CFBundleURLTypes.0.CFBundleURLSchemes.0'), 'foxwarm-node', 'URL scheme')
  expect(plist('CFBundleShortVersionString'), version, 'CFBundleShortVersionString')
  expect(plist('CFBundleVersion'), String(build), 'CFBundleVersion')
  expect(plist('LSMinimumSystemVersion'), '15.0', 'LSMinimumSystemVersion')
  for (const key of PRIVACY_PURPOSE_KEYS) {
    if (!plist(key)) throw new Error(`Info.plist lacks ${key}`)
    for (const language of LOCALIZATIONS) {
      const strings = path.join(app, 'Contents/Resources', `${language}.lproj/InfoPlist.strings`)
      if (!capture('plutil', ['-extract', key, 'raw', strings])) throw new Error(`${language}.lproj/InfoPlist.strings lacks ${key}`)
    }
  }
  const executable = path.join(app, 'Contents/MacOS', plist('CFBundleExecutable'))
  if (!(fs.statSync(executable).mode & 0o111)) throw new Error('The bundle executable is not executable')
  for (const file of REQUIRED) {
    if (!(fs.statSync(path.join(app, 'Contents', file), { throwIfNoEntry: false })?.size > 0)) throw new Error(`Missing or empty bundle file: ${file}`)
  }
  if (!(fs.statSync(path.join(app, 'Contents/MonoBundle/foxwarm-pty-helper')).mode & 0o111)) throw new Error('foxwarm-pty-helper is not executable')
  const contents = path.join(app, 'Contents')
  const files = fs.readdirSync(contents, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.relative(contents, path.join(entry.parentPath, entry.name)))
  for (const file of files) {
    if (/\.(?:pdb|dll|pkg)$|\.dSYM(?:\/|$)/i.test(file)) throw new Error(`Managed, debug or installer artifact in the NativeAOT bundle: ${file}`)
    if (/(?:^|\/)(?:state|agents|logs|\.git|obj)(?:\/|$)|(?:^|\/)(?:\.env|credential\.json|settings\.json)$/i.test(file)) throw new Error(`Installation or build data in bundle: ${file}`)
  }
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app])
  const linked = capture('otool', ['-L', executable])
  const unexpected = unexpectedLibraries(linked)
  if (unexpected.length) throw new Error('The executable links bundled or foreign libraries:\n' + linked)
  const natives = files.filter(file => /\.dylib$|(?:^|\/)foxwarm-pty-helper$/.test(file)).map(file => path.join(contents, file))
  const dependencies = capture('otool', ['-L', executable, ...natives])
  if (/\/(?:opt\/homebrew|usr\/local)\//.test(dependencies)) throw new Error('Bundled natives depend on Homebrew:\n' + dependencies)
  const arch = rid === 'osx-arm64' ? 'arm64' : 'x86_64'
  for (const file of [executable, ...natives]) {
    const architectures = capture('lipo', ['-archs', file]).split(/\s+/)
    if (!architectures.includes(arch)) throw new Error(`${path.relative(app, file)} lacks ${arch}: ${architectures.join(' ')}`)
  }
  return { executable: path.relative(app, executable), linked: linked.split('\n').slice(1).map(line => line.trim().split(' ')[0]).filter(Boolean), files: files.length }
}

function bundleBytes(app) {
  let total = 0
  for (const entry of fs.readdirSync(app, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) total += fs.statSync(path.join(entry.parentPath, entry.name)).size
  }
  return total
}

async function main() {
  const { values } = parseArgs({ options: {
    output: { type: 'string' }, rid: { type: 'string', default: 'osx-arm64' }, build: { type: 'string' }, summary: { type: 'string' }, 'bundle-copy': { type: 'string' },
  } })
  if (!values.output?.endsWith('.zip')) throw new Error('--output must name the .zip to write')
  if (process.platform !== 'darwin') throw new Error('Build the macOS app on macOS')
  if (!['osx-arm64', 'osx-x64'].includes(values.rid)) throw new Error('--rid must be osx-arm64 or osx-x64')
  const build = values.build ?? capture('git', ['show', '-s', '--format=%ct', 'HEAD'])
  if (!/^[1-9][0-9]*$/.test(build)) throw new Error('--build must be a positive integer')
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
  if (!fs.existsSync(path.join(root, 'packages/browser-host/dist/browser-host.bundle.cjs'))) throw new Error('Run npm run build:host first')

  // The Apple SDK builds and ad-hoc signs the bundle in the project's output directory; the
  // publish directory stays empty. The bundle is copied whole, so its signature stays valid.
  const built = path.join(root, project, 'bin/Release/net10.0-macos', values.rid, bundleName)
  fs.rmSync(built, { recursive: true, force: true })
  run('dotnet', ['publish', `${project}/Foxwarm.NodeApp.Mac.csproj`, '-c', 'Release', '-r', values.rid, '--self-contained', 'true',
    '-p:PublishAot=true', '-p:StripSymbols=true', '-p:DebugType=None', '-p:DebugSymbols=false', `-p:FoxwarmBuild=${build}`])
  if (!fs.existsSync(path.join(built, 'Contents/Info.plist'))) throw new Error(`The Apple SDK did not produce ${built}`)
  const check = checkBundle(built, { version, build, rid: values.rid })

  const output = path.resolve(values.output)
  fs.mkdirSync(path.dirname(output), { recursive: true })
  const staging = fs.mkdtempSync(path.join(path.dirname(output), '.node-app-stage-'))
  try {
    const staged = path.join(staging, bundleName)
    run('ditto', [built, staged])
    fs.rmSync(output, { force: true })
    run('ditto', ['-c', '-k', '--keepParent', staged, output])
    if (values['bundle-copy']) {
      fs.rmSync(path.join(values['bundle-copy'], bundleName), { recursive: true, force: true })
      fs.mkdirSync(values['bundle-copy'], { recursive: true })
      run('ditto', [staged, path.join(values['bundle-copy'], bundleName)])
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
  const bytes = fs.statSync(output).size
  if (bytes > SIZE_CEILING) throw new Error(`${path.basename(output)} is ${bytes} bytes, above the ${SIZE_CEILING}-byte ceiling`)
  const sha256 = createHash('sha256').update(fs.readFileSync(output)).digest('hex')
  fs.writeFileSync(output + '.sha256', `${sha256}  ${path.basename(output)}\n`)
  const summary = { file: path.basename(output), rid: values.rid, version, build: Number(build), bytes, sha256, bundleBytes: bundleBytes(built), ...check }
  // Beside the downloads, never among them: the channel deployment stages that directory.
  if (values.summary) fs.writeFileSync(values.summary, JSON.stringify(summary, null, 2) + '\n')
  console.log(JSON.stringify(summary, null, 2))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
