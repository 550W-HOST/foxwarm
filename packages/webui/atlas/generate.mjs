#!/usr/bin/env node
// Generates the product atlas: screenshots of each journey in journeys.yaml, a static HTML
// browser and a Markdown index for agents, in one self-contained directory.
//
//   npm run atlas -- --out <dir> [options]
//
//   --out <dir>          output directory (required); replaced on each run, so it must be
//                        empty, missing or an earlier atlas
//   --journeys J03,J05   only these journeys (default: all)
//   --tours a,b | none   tours to run (default: every tour a selected journey uses)
//   --tests a,b | none   test files to run (default: every test a selected journey uses)
//   --raw <dir>          where tours and tests write screenshots (default: <out>.raw); cleared
//                        before a run, so it must be empty, missing or an earlier raw directory
//   --render-only        reuse the screenshots already in --raw; run nothing
//   --parallel <n>       browser tests to run at once (default: 1; at most 2)
//
// Needs what the tours and tests need: a Debug build of Main with the current WebUI
// (npm run build, then dotnet build dotnet/Foxwarm/Foxwarm.csproj), DOTNET_ROOT and Chromium
// in FOXWARM_E2E_CHROMIUM. Serve the output with any static file server.
import { spawn, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import yaml from 'js-yaml'
import { renderHtml } from './render-html.mjs'
import { renderMarkdown } from './render-markdown.mjs'

const atlasRoot = import.meta.dirname
const repoRoot = resolve(atlasRoot, '../../..')
const testDir = join(repoRoot, 'packages/webui/test')

export async function loadJourneys() {
  const manifest = yaml.load(await readFile(join(atlasRoot, 'journeys.yaml'), 'utf8'))
  const ids = new Set()
  for (const journey of manifest.journeys) {
    if (ids.has(journey.id)) throw new Error(`Duplicate journey ${journey.id}`)
    ids.add(journey.id)
    const steps = new Set()
    for (const step of journey.steps) {
      if (steps.has(step.id)) throw new Error(`Duplicate step ${journey.id}.${step.id}`)
      steps.add(step.id)
    }
  }
  return manifest.journeys
}

function parseArgs(argv) {
  const options = { parallel: 1 }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const value = () => argv[++index]
    if (arg === '--out') options.out = resolve(value())
    else if (arg === '--raw') options.raw = resolve(value())
    else if (arg === '--journeys') options.journeys = value().split(',').filter(Boolean)
    else if (arg === '--tours') options.tours = value().split(',').filter(Boolean)
    else if (arg === '--tests') options.tests = value().split(',').filter(Boolean)
    else if (arg === '--render-only') options.renderOnly = true
    else if (arg === '--parallel') options.parallel = Math.max(1, Math.min(2, Number(value()) || 1))
    else throw new Error(`Unknown option ${arg}`)
  }
  if (!options.out) throw new Error('--out <dir> is required')
  options.raw ||= `${options.out}.raw`
  return options
}

const within = (path, parent) => { const rel = relative(parent, path); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) }

// Both directories are deleted and recreated, so they may hold nothing but the atlas's own
// output: they can't overlap, contain the checkout or the home directory, or hold other files.
// A re-render reads --raw and leaves it alone.
export async function checkDirectories({ out, raw, renderOnly }) {
  if (within(out, raw) || within(raw, out)) throw new Error(`--out ${out} and --raw ${raw} must be separate directories, neither inside the other`)
  const cleared = [['--out', out, 'atlas.json'], ...(renderOnly ? [] : [['--raw', raw, '_logs']])]
  for (const [flag, dir, marker] of cleared) {
    for (const keep of [repoRoot, process.cwd(), homedir()]) if (within(keep, dir)) throw new Error(`${flag} ${dir} contains ${keep}; choose a directory of its own`)
    if (!existsSync(dir)) continue
    const entries = await readdir(dir)
    if (entries.length && !entries.includes(marker)) throw new Error(`${flag} ${dir} has other files and no ${marker}; choose an empty or new directory`)
  }
}

const sourcesOf = journeys => journeys.flatMap(journey => journey.steps.flatMap(step => step.sources || []))

function run(command, args, { env, log, timeoutMs }) {
  return new Promise(done => {
    const child = spawn(command, args, { cwd: repoRoot, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    child.stdout.on('data', bytes => log.write(bytes))
    child.stderr.on('data', bytes => log.write(bytes))
    // On timeout, SIGTERM first: the tour runner then stops the Main and browser it started,
    // which run in process groups of their own. SIGKILL follows if it doesn't exit.
    let kill
    const signal = name => { try { process.kill(-child.pid, name) } catch {} }
    const timer = timeoutMs && setTimeout(() => {
      log.write(`\nTimed out after ${timeoutMs / 1000}s\n`)
      signal('SIGTERM')
      kill = setTimeout(() => signal('SIGKILL'), 45_000)
    }, timeoutMs)
    child.on('close', code => { clearTimeout(timer); clearTimeout(kill); done(code) })
  })
}

async function runSources(options, journeys, commit) {
  const sources = sourcesOf(journeys)
  const tours = options.tours?.[0] === 'none' ? [] : options.tours || [...new Set(sources.filter(source => source.tour).map(source => source.tour))]
  const tests = options.tests?.[0] === 'none' ? [] : options.tests || [...new Set(sources.filter(source => source.test).map(source => source.test))]
  await rm(options.raw, { recursive: true, force: true })
  await mkdir(join(options.raw, '_logs'), { recursive: true })
  const env = { FOXWARM_SCREENSHOT_DIR: options.raw, FOXWARM_SCREENSHOT_COMMIT: commit }
  const results = []
  if (tours.length) {
    console.log(`Tours: ${tours.join(', ')}`)
    const log = (await open(join(options.raw, '_logs/tours.log'), 'w')).createWriteStream()
    const started = Date.now()
    const code = await run(process.execPath, [join(atlasRoot, 'run-tours.mjs'), ...tours], { env, log, timeoutMs: 30 * 60_000 })
    log.end()
    results.push({ kind: 'tours', name: tours.join(','), code, seconds: Math.round((Date.now() - started) / 1000) })
    console.log(`  tours finished: exit ${code}`)
  }
  const queue = [...tests]
  async function worker() {
    for (let file; (file = queue.shift());) {
      const path = join(testDir, file)
      if (!existsSync(path)) { results.push({ kind: 'test', name: file, code: 'missing' }); continue }
      const log = (await open(join(options.raw, `_logs/${file}.log`), 'w')).createWriteStream()
      const started = Date.now()
      const code = await run(process.execPath, ['--test', '--test-concurrency=1', relative(repoRoot, path)], { env, log, timeoutMs: 10 * 60_000 })
      log.end()
      results.push({ kind: 'test', name: file, code, seconds: Math.round((Date.now() - started) / 1000) })
      console.log(`  ${file}: exit ${code}`)
    }
  }
  if (tests.length) console.log(`Tests: ${tests.length}`)
  await Promise.all(Array.from({ length: options.parallel }, worker))
  await writeFile(join(options.raw, '_logs/run.json'), JSON.stringify({ commit, results }, null, 2) + '\n')
  return results
}

async function pngSize(file) {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(24)
    await handle.read(buffer, 0, 24, 0)
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  } finally { await handle.close() }
}

const globToRegExp = glob => new RegExp(`^${glob.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
const humanize = stem => stem.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()

// Screenshots from tests that use page.screenshot() directly carry no record; the manifest's
// `shots` patterns place them and their names suggest the variant. A source's `mode` states
// it where the name doesn't. The viewport is unknown; the image size is kept instead.
function inferRecord(stem, size, source, commit) {
  const lower = stem.toLowerCase()
  const phone = /(^|[-_])(mobile|phone|narrow|390)([-_]|$)/.test(lower)
  return {
    caption: humanize(stem),
    locale: /(^|[-_])zh(-cn)?([-_]|$)/.test(lower) ? 'zh-CN' : 'en',
    device: phone ? 'phone' : 'desktop',
    mode: source.mode || (/simple/.test(lower) ? 'simple' : 'full'),
    theme: /dark/.test(lower) ? 'dark' : 'light',
    imageSize: { width: size.width, height: size.height },
    source: `packages/webui/test/${source.test}`,
    commit,
    inferred: true,
  }
}

async function collect(raw, journeys, commit) {
  const byStep = new Map(journeys.flatMap(journey => journey.steps.map(step => [`${journey.id}.${step.id}`, { journey, step, shots: [] }])))
  const testPatterns = []
  for (const journey of journeys) {
    for (const step of journey.steps) {
      for (const source of step.sources || []) {
        if (source.test && source.shots) testPatterns.push({ dir: source.test.replace(/\.mjs$/, ''), source, patterns: source.shots.map(globToRegExp), key: `${journey.id}.${step.id}` })
      }
    }
  }
  const unassigned = []
  if (!existsSync(raw)) return { byStep, unassigned }
  for (const dir of (await readdir(raw)).sort()) {
    if (dir.startsWith('_')) continue
    const files = (await readdir(join(raw, dir))).filter(name => name.endsWith('.png')).sort()
    for (const name of files) {
      const stem = basename(name, '.png')
      const file = join(raw, dir, name)
      const recordFile = join(raw, dir, `${stem}.json`)
      if (existsSync(recordFile)) {
        const record = JSON.parse(await readFile(recordFile, 'utf8'))
        const target = byStep.get(`${record.journey}.${record.step}`)
        if (target) target.shots.push({ ...record, raw: file, sourceDir: dir, stem })
        else unassigned.push({ raw: file, reason: `unknown step ${record.journey}.${record.step}` })
        continue
      }
      const match = testPatterns.find(entry => entry.dir === dir && entry.patterns.some(pattern => pattern.test(stem)))
      if (!match) { unassigned.push({ raw: file, reason: 'no journey step lists it' }); continue }
      const size = await pngSize(file)
      byStep.get(match.key).shots.push({ ...inferRecord(stem, size, match.source, commit), raw: file, sourceDir: dir, stem })
    }
  }
  return { byStep, unassigned }
}

export async function buildAtlas({ out, raw, journeys, commit, results = [] }) {
  const { byStep, unassigned } = await collect(raw, journeys, commit)
  await rm(out, { recursive: true, force: true })
  await mkdir(out, { recursive: true })
  const model = {
    generatedAt: new Date().toISOString(),
    commit,
    runs: results,
    journeys: [],
    unassigned: unassigned.map(entry => ({ file: relative(raw, entry.raw), reason: entry.reason })),
  }
  for (const journey of journeys) {
    const key = `${journey.id}-${journey.slug}`
    const entry = { id: journey.id, slug: journey.slug, key, title: journey.title, titleZh: journey.titleZh, summary: journey.summary, behaviors: journey.behaviors || [], steps: [] }
    for (const step of journey.steps) {
      const { shots } = byStep.get(`${journey.id}.${step.id}`)
      // Tours first, in capture order; then tests by file and name.
      shots.sort((a, b) => Number(!!a.inferred) - Number(!!b.inferred) || a.sourceDir.localeCompare(b.sourceDir) || (a.capturedAt || '').localeCompare(b.capturedAt || '') || a.stem.localeCompare(b.stem))
      const images = []
      for (const shot of shots) {
        const image = `img/${key}/${step.id}--${shot.sourceDir}--${shot.stem}.png`
        await mkdir(dirname(join(out, image)), { recursive: true })
        await copyFile(shot.raw, join(out, image))
        const { raw: _raw, sourceDir: _dir, stem: _stem, journey: _journey, step: _step, ...record } = shot
        images.push({ image, ...record })
      }
      entry.steps.push({ id: step.id, title: step.title, titleZh: step.titleZh, sources: step.sources || [], shots: images })
    }
    model.journeys.push(entry)
  }
  await writeFile(join(out, 'atlas.json'), JSON.stringify(model, null, 2) + '\n')
  await renderHtml(out, model)
  await renderMarkdown(out, model)
  return model
}

function gitCommit() {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim() } catch { return '' }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const options = parseArgs(process.argv.slice(2))
  const all = await loadJourneys()
  const journeys = options.journeys ? all.filter(journey => options.journeys.includes(journey.id)) : all
  if (!journeys.length) throw new Error('No journeys selected')
  await checkDirectories(options)
  // A re-render keeps the commit the screenshots were taken at; unknown when the raw
  // directory doesn't record it.
  let commit = '', results = []
  if (!options.renderOnly) results = await runSources(options, journeys, commit = gitCommit())
  else if (!existsSync(options.raw)) throw new Error(`--raw ${options.raw} doesn't exist; nothing to render`)
  else if (existsSync(join(options.raw, '_logs/run.json'))) ({ commit, results } = JSON.parse(await readFile(join(options.raw, '_logs/run.json'), 'utf8')))
  const model = await buildAtlas({ out: options.out, raw: options.raw, journeys, commit, results })
  const shots = model.journeys.reduce((sum, journey) => sum + journey.steps.reduce((count, step) => count + step.shots.length, 0), 0)
  const empty = model.journeys.flatMap(journey => journey.steps.filter(step => !step.shots.length).map(step => `${journey.id}.${step.id}`))
  console.log(`Atlas: ${shots} screenshots in ${model.journeys.length} journeys at ${options.out}`)
  if (empty.length) console.log(`Steps without screenshots: ${empty.join(', ')}`)
  if (model.unassigned.length) console.log(`${model.unassigned.length} screenshot(s) not placed in a journey (see atlas.json)`)
  const failed = results.filter(result => result.code !== 0)
  if (failed.length) console.log(`Failed runs (logs in ${join(options.raw, '_logs')}): ${failed.map(result => result.name).join(', ')}`)
}
