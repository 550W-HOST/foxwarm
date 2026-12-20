// Management › Usage's This week on a hosted tenant with platform models: the budget week, cut
// into local days. Runs in a fixed time zone so the midnights are known.
process.env.TZ = 'Asia/Shanghai'

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'

// The module reads the deployment base path when it loads.
globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' } }

const webuiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-usage-budget-week-'))
const bundledPath = path.join(tempDir, 'usageOverview.mjs')
await esbuild.build({
  entryPoints: [path.join(webuiRoot, 'src/usageOverview.ts')],
  outfile: bundledPath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})
const { budgetWeekRange } = await import(pathToFileURL(bundledPath).href)
after(() => rm(tempDir, { recursive: true, force: true }))

const local = (text) => new Date(text).getTime()

test('a budget week that starts mid-day has partial first and last days', () => {
  // 23:04 on Thursday Dec 17 to 23:04 on Thursday Dec 24, UTC+8.
  const range = budgetWeekRange('2026-12-17T15:04:00Z', '2026-12-24T15:04:00Z')
  assert.equal(range.unit, 'day')
  assert.deepEqual(range.boundaries, [
    local('2026-12-17T23:04:00+08:00'),
    ...[18, 19, 20, 21, 22, 23, 24].map(day => local(`2026-12-${day}T00:00:00+08:00`)),
    local('2026-12-24T23:04:00+08:00'),
  ])
})

test('a budget week that starts at local midnight has seven whole days', () => {
  const range = budgetWeekRange('2026-12-16T16:00:00Z', '2026-12-23T16:00:00Z')
  assert.deepEqual(range.boundaries, [17, 18, 19, 20, 21, 22, 23, 24].map(day => local(`2026-12-${day}T00:00:00+08:00`)))
})

test('an unreadable period has no budget week', () => {
  assert.equal(budgetWeekRange('not a time', '2026-12-24T15:04:00Z'), null)
  assert.equal(budgetWeekRange('2026-12-24T15:04:00Z', '2026-12-17T15:04:00Z'), null)
})
