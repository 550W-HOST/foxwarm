// Product screenshots from browser tests and atlas tours.
//
// FOXWARM_SCREENSHOT_DIR is the one switch. Unset, nothing here writes anything and shot()
// returns at once. Set, each test or tour writes into its own subdirectory, named after its
// file, so tests sharing a run cannot overwrite each other's files:
//
//   const shots = screenshotDir(import.meta.url)   // directory path, or undefined when off
//   await shot(page, { journey: 'J03', step: 'streaming', caption: 'Reply streams in' })
//
// shot() writes a PNG and, beside it, a JSON record of the journey, step, caption, locale,
// viewport, device, mode, theme, source file and commit, which the product atlas collects
// (packages/webui/atlas). Journey and step IDs come from packages/webui/atlas/journeys.yaml.
// FOXWARM_E2E_SCREENSHOT_DIR is a different directory: the test runner's per-attempt
// artifact directory for failure diagnostics.
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SCREENSHOT_ENV = 'FOXWARM_SCREENSHOT_DIR'
const repoRoot = resolve(import.meta.dirname, '../../..')
const used = new Set()
let commit

/** The calling file's screenshot directory, created on first use; undefined when screenshots are off. */
export function screenshotDir(fileUrl) {
  const root = process.env[SCREENSHOT_ENV]
  if (!root) return undefined
  const dir = join(resolve(root), sourceName(fileUrl))
  mkdirSync(dir, { recursive: true })
  return dir
}

export const screenshotsEnabled = () => Boolean(process.env[SCREENSHOT_ENV])

function sourceName(fileUrl) {
  return basename(fileUrl.startsWith('file:') ? fileURLToPath(fileUrl) : fileUrl).replace(/\.m?[jt]s$/, '')
}

// The first stack frame outside this module names the test or tour that called shot().
function callerFile() {
  const self = fileURLToPath(import.meta.url)
  for (const line of String(new Error().stack).split('\n').slice(1)) {
    const match = line.match(/(file:\/\/[^\s)]+?|\/[^\s()]+?):\d+:\d+\)?\s*$/)
    if (!match) continue
    const file = match[1].startsWith('file:') ? fileURLToPath(match[1]) : match[1]
    if (file !== self && !file.startsWith('node:')) return file
  }
  return 'unknown'
}

function currentCommit() {
  if (commit !== undefined) return commit
  commit = process.env.FOXWARM_SCREENSHOT_COMMIT || ''
  if (!commit) {
    try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch {}
  }
  return commit
}

const slug = value => String(value).replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '')

/**
 * Writes one screenshot with its record when FOXWARM_SCREENSHOT_DIR is set.
 * Options: journey, step, caption (required); name (file stem; default from journey, step and
 * the page state); clip ({x, y, width, height}); element (ElementHandle or selector, clipped
 * with `padding`); fullPage; and overrides for locale, mode ('simple' | 'full') and theme.
 * Returns the PNG path, or undefined when screenshots are off.
 */
export async function shot(page, options) {
  if (!screenshotsEnabled()) return undefined
  const { journey, step, caption } = options
  if (!journey || !step || !caption) throw new Error('shot() needs journey, step and caption')
  const source = callerFile()
  const dir = screenshotDir(source)
  const state = await page.evaluate(() => ({
    locale: document.documentElement.lang || navigator.language,
    theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
    mode: document.querySelector('[data-simple-app]') ? 'simple' : 'full',
    width: window.innerWidth,
    height: window.innerHeight,
    scale: window.devicePixelRatio,
  })).catch(() => ({}))
  const viewport = page.viewport?.() || {}
  const record = {
    journey,
    step,
    caption,
    locale: options.locale || state.locale || 'en',
    viewport: { width: viewport.width || state.width, height: viewport.height || state.height, deviceScaleFactor: viewport.deviceScaleFactor || state.scale || 1 },
    mode: options.mode || state.mode || 'full',
    theme: options.theme || state.theme || 'light',
    source: relative(repoRoot, source).split('\\').join('/'),
    commit: currentCommit(),
    capturedAt: new Date().toISOString(),
  }
  record.device = record.viewport.width <= 600 ? 'phone' : 'desktop'
  const base = slug(options.name || [journey, step, record.locale, record.device, record.mode, record.theme === 'dark' ? 'dark' : ''].filter(Boolean).join('-'))
  // A repeated name within one process gets a counter instead of overwriting the earlier image.
  let stem = base
  for (let index = 2; used.has(join(dir, stem)); index++) stem = `${base}-${index}`
  used.add(join(dir, stem))
  let clip = options.clip
  if (options.element) {
    const handle = typeof options.element === 'string' ? await page.$(options.element) : options.element
    const box = handle && await handle.boundingBox()
    if (!box) throw new Error(`shot(): ${options.element} is not visible`)
    const padding = options.padding ?? 8
    clip = { x: Math.max(0, box.x - padding), y: Math.max(0, box.y - padding), width: box.width + padding * 2, height: box.height + padding * 2 }
  }
  if (clip) record.clip = clip
  const file = join(dir, `${stem}.png`)
  await page.screenshot({ path: file, captureBeyondViewport: false, ...(clip ? { clip } : {}), ...(options.fullPage ? { fullPage: true } : {}) })
  await writeFile(join(dir, `${stem}.json`), JSON.stringify(record, null, 2) + '\n')
  return file
}
