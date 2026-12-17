import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { archive, assetName, writeChecksums } from './package.mjs'

const root = path.resolve(import.meta.dirname, '../..')
const unix = { skip: process.platform === 'win32' }
function scratch(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'foxwarm-package-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}
function executable(file, content) {
  fs.writeFileSync(file, '#!/bin/bash\nset -eu\n' + content + '\n', { mode: 0o755 })
}

test('Windows ZIP archives preserve deeply nested Code resource paths', { skip: process.platform !== 'win32' }, t => {
  const work = scratch(t), payload = path.join(work, 'payload'), output = path.join(work, 'out')
  const relative = Array(12).fill('nested-code-resource').join('/') + '/asset.txt'
  const resource = path.join(payload, relative)
  assert(resource.length > 260)
  fs.mkdirSync(path.dirname(resource), { recursive: true })
  fs.mkdirSync(output)
  fs.writeFileSync(resource, 'deep Code resource')
  const file = archive('desktop-win-x64', payload, output)
  const read = spawnSync('python', ['-c',
    'import sys,zipfile; print(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]).decode())',
    file, 'payload/' + relative], { encoding: 'utf8' })
  assert.equal(read.status, 0, read.stderr)
  assert.equal(read.stdout.trim(), 'deep Code resource')
})

test('portable tar archives normalize timestamps and ownership and preserve executable files and symlinks', unix, t => {
  const work = scratch(t), payload = path.join(work, 'payload'), output = path.join(work, 'out')
  fs.mkdirSync(payload); fs.mkdirSync(output)
  executable(path.join(payload, 'Foxwarm'), 'exit 0')
  fs.writeFileSync(path.join(payload, 'z-last.txt'), 'release data')
  fs.symlinkSync('Foxwarm', path.join(payload, 'current'))
  const file = archive('osx-arm64', payload, output), first = fs.readFileSync(file)
  for (const entry of ['Foxwarm', 'z-last.txt']) fs.utimesSync(path.join(payload, entry), 900, 1000)
  assert.deepEqual(fs.readFileSync(archive('osx-arm64', payload, output)), first)
  const metadata = spawnSync('python3', ['-c', `
import json, sys, tarfile
with tarfile.open(sys.argv[1]) as archive:
    print(json.dumps([{'name': x.name, 'uid': x.uid, 'gid': x.gid, 'time': x.mtime,
                      'mode': x.mode, 'link': x.linkname} for x in archive.getmembers()]))
`, file], { encoding: 'utf8' })
  assert.equal(metadata.status, 0, metadata.stderr)
  const entries = JSON.parse(metadata.stdout)
  assert.deepEqual(entries.map(entry => entry.name), ['payload', 'payload/Foxwarm', 'payload/current', 'payload/z-last.txt'])
  assert(entries.every(entry => entry.uid === 0 && entry.gid === 0 && entry.time === entries[0].time))
  assert(entries[1].mode & 0o111)
  assert.equal(entries[2].link, 'Foxwarm')
})

// framework: the package is framework-dependent and an ASP.NET Core 10 runtime is installed.
function installer(t, framework = false) {
  const work = scratch(t), bin = path.join(work, 'bin'), assets = path.join(work, 'assets'), payload = path.join(work, 'payload')
  fs.mkdirSync(bin); fs.mkdirSync(assets); fs.mkdirSync(payload)
  // Model the stock macOS tool selection: shasum, no sha256sum, no ldconfig or tmux.
  for (const command of ['tar', 'gzip', 'shasum', 'cat', 'dirname', 'mkdir', 'mktemp', 'rm', 'grep', 'sed', 'find', 'mv', 'ln', 'cp']) {
    const found = spawnSync('/bin/bash', ['-c', `command -v ${command}`], { encoding: 'utf8' }).stdout.trim()
    assert(found, `${command} is required for the installer fixture`)
    fs.symlinkSync(found, path.join(bin, command))
  }
  executable(path.join(bin, 'uname'), 'if [ "$1" = -s ]; then echo Darwin; else echo "${TEST_ARCH:-arm64}"; fi')
  executable(path.join(bin, 'curl'), `while [ "$#" -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2 ;; --retry) shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac
done
printf '%s\\n' "\${url##*/}" >> "$TEST_WORK/downloads"
cp "$TEST_WORK/assets/\${url##*/}" "$out"`)
  if (framework) executable(path.join(bin, 'dotnet'), 'if [ "$1" = --list-runtimes ]; then echo "Microsoft.AspNetCore.App 10.0.0 [/owned]"; else printf inspected > "$TEST_WORK/inspected"; fi')
  executable(path.join(payload, 'Foxwarm'), 'printf inspected > "$TEST_WORK/inspected"')
  executable(path.join(payload, 'foxwarmctl'), 'exit 0')
  const target = framework ? 'osx-arm64' : 'osx-arm64-native'
  fs.writeFileSync(path.join(payload, 'release.json'), JSON.stringify({ version: '0.9.0', rid: 'osx-arm64', target, selfContained: !framework,
    ...(framework ? {} : { native: true }), asset: assetName(target) }, null, 2) + '\n')
  const packagePath = archive(target, payload, assets)
  writeChecksums(assets)
  const env = { PATH: bin, HOME: work, TEST_WORK: work, TMPDIR: work }
  const run = (args = [], extra = {}) => spawnSync('/bin/bash', [path.join(root, 'install-foxwarm.sh'), '--no-start', ...args], { cwd: work, env: { ...env, ...extra }, encoding: 'utf8' })
  return { work, packagePath, run, target }
}

// Like Linux, macOS uses the native package unless the framework-dependent one is chosen,
// also when an ASP.NET Core runtime is installed.
for (const framework of [false, true]) test(`Darwin installer ${framework ? 'installs the chosen framework-dependent' : 'defaults to the native'} asset and verifies it with shasum`, unix, t => {
  const f = installer(t, framework), result = f.run(framework ? ['--framework-dependent'] : [])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.doesNotMatch(result.stdout + result.stderr, /Checking existing data/)
  if (!framework) assert.match(result.stdout, /native package/)
  assert.equal(fs.readFileSync(path.join(f.work, 'downloads'), 'utf8'), assetName(f.target) + '\nSHA256SUMS\n')
  assert.equal(fs.readFileSync(path.join(f.work, 'inspected'), 'utf8'), 'inspected')
  assert.equal(fs.realpathSync(path.join(f.work, 'foxwarm/runtime/current')), path.join(f.work, 'foxwarm/runtime/0.9.0'))
})

test('Darwin --package install rejects another RID before upgrade inspection', unix, t => {
  const f = installer(t)
  const manifest = path.join(f.work, 'payload/release.json')
  fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').replaceAll('osx-arm64', 'linux-x64'))
  archive(f.target, path.join(f.work, 'payload'), path.join(f.work, 'assets'))
  const result = f.run(['--package', f.packagePath])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /for linux-x64, not osx-arm64/)
  assert(!fs.existsSync(path.join(f.work, 'inspected')))
})
