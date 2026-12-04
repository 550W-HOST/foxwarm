#!/usr/bin/env node
// Writes the Foxwarm Node app's update manifest, foxwarm-node-latest-v<protocol>.json, beside the
// two qualified channel files in a downloads directory. The app's notify-only update check reads
// it (NodeAppUpdateFeed): {protocol, version, build, commit, windows:{file, sha256, bytes}, macos:{…}}.
//
//   node scripts/release/node-app/channel-manifest.mjs --downloads DIR \
//     --windows-summary size.json --macos-summary size.json --commit SHA
//
// The summaries are the packaging jobs' size.json files; both builds must carry the same version
// and build number. Each file's digest is recomputed and must match its .sha256 sidecar.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const CHANNEL_FILES = {
  windows: /^foxwarm-node-win-x64-setup-latest-v([1-9][0-9]*)\.exe$/,
  macos: /^foxwarm-node-osx-arm64-latest-v([1-9][0-9]*)\.zip$/,
}

export const manifestName = protocol => `foxwarm-node-latest-v${protocol}.json`

function channelFile(downloads, platform) {
  const matches = fs.readdirSync(downloads).filter(name => CHANNEL_FILES[platform].test(name))
  if (matches.length !== 1) throw new Error(`Expected one ${platform} channel file in ${downloads}, found ${matches.length}`)
  const file = matches[0]
  const bytes = fs.readFileSync(path.join(downloads, file))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const sidecar = fs.readFileSync(path.join(downloads, file + '.sha256'), 'utf8')
  if (sidecar !== `${sha256}  ${file}\n`) throw new Error(`${file}.sha256 does not match ${file}`)
  return { file, sha256, bytes: bytes.length, protocol: Number(file.match(CHANNEL_FILES[platform])[1]) }
}

/** Builds the manifest object and returns it with its file name; writes nothing. */
export function channelManifest({ downloads, summaries, commit }) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('--commit must be the full commit SHA')
  const assets = { windows: channelFile(downloads, 'windows'), macos: channelFile(downloads, 'macos') }
  if (assets.windows.protocol !== assets.macos.protocol) throw new Error('The Windows and macOS files belong to different protocol channels')
  const { version, build } = summaries.windows
  for (const [platform, summary] of Object.entries(summaries)) {
    if (summary.version !== version || summary.build !== build) {
      throw new Error(`The ${platform} build is ${summary.version} (${summary.build}), not ${version} (${build})`)
    }
    if (summary.sha256 !== assets[platform].sha256) throw new Error(`The ${platform} summary describes another file than ${assets[platform].file}`)
  }
  if (typeof version !== 'string' || !/^[0-9A-Za-z.+-]{1,64}$/.test(version)) throw new Error(`Unexpected version: ${version}`)
  if (!Number.isSafeInteger(build) || build <= 0) throw new Error(`Unexpected build number: ${build}`)
  const protocol = assets.windows.protocol
  const entry = ({ file, sha256, bytes }) => ({ file, sha256, bytes })
  return {
    name: manifestName(protocol),
    manifest: { protocol, version, build, commit, windows: entry(assets.windows), macos: entry(assets.macos) },
  }
}

function main() {
  const { values } = parseArgs({ options: {
    downloads: { type: 'string' }, 'windows-summary': { type: 'string' }, 'macos-summary': { type: 'string' }, commit: { type: 'string' },
  } })
  for (const option of ['downloads', 'windows-summary', 'macos-summary', 'commit']) {
    if (!values[option]) throw new Error(`--${option} is required`)
  }
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
  const downloads = path.resolve(values.downloads)
  const { name, manifest } = channelManifest({
    downloads,
    summaries: { windows: read(values['windows-summary']), macos: read(values['macos-summary']) },
    commit: values.commit,
  })
  fs.writeFileSync(path.join(downloads, name), JSON.stringify(manifest, null, 2) + '\n')
  console.log(`${name}\n${JSON.stringify(manifest, null, 2)}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
