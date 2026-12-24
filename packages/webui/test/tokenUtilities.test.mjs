import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

// The `fw` token utilities (tailwind.config.js) read theme variables. A misspelled variable name
// would leave a utility silently empty, so every name they use must come from the theme runtime's
// projection or from the derived values in index.css.

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const require = createRequire(path.join(webuiRoot, 'package.json'))
const loadConfig = require('tailwindcss/loadConfig')
const tailwind = require('tailwindcss')
const postcss = require('postcss')

const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-token-utilities-test-'))
after(async () => rm(tempDir, { recursive: true, force: true }))

const bundlePath = path.join(tempDir, 'theme.mjs')
await esbuild.build({
  entryPoints: [path.join(webuiRoot, 'src/theme/index.ts')],
  outfile: bundlePath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})
const theme = await import(pathToFileURL(bundlePath).href)

const configPath = path.join(webuiRoot, 'tailwind.config.js')
const config = loadConfig(configPath)
const indexCss = await readFile(path.join(webuiRoot, 'src/index.css'), 'utf8')

const TOKEN_SCALES = ['fontSize', 'borderRadius', 'height', 'minHeight', 'boxShadow', 'transitionDuration']
const variablesIn = value => [...JSON.stringify(value).matchAll(/var\((--foxwarm-[a-z0-9-]+)\)/g)].map(match => match[1])

/** Every `--foxwarm-*` name declared in a `:root` rule of index.css. */
function rootDeclarations(css) {
  const names = new Set()
  for (const block of css.matchAll(/:root\s*\{([^}]*)\}/g)) {
    for (const declaration of block[1].matchAll(/(--foxwarm-[a-z0-9-]+)\s*:/g)) names.add(declaration[1])
  }
  return names
}

test('token utilities use only variables the theme runtime or index.css provides', () => {
  const projected = new Set()
  for (const builtin of theme.BUILTIN_THEMES) {
    for (const mode of ['light', 'dark']) {
      for (const name of Object.keys(theme.themeVariantCssVariables(builtin.variants[mode]))) projected.add(name)
    }
  }
  const derived = rootDeclarations(indexCss)
  const used = new Set()
  for (const scale of TOKEN_SCALES) {
    const entries = Object.entries(config.theme.extend[scale] || {}).filter(([key]) => key === 'fw' || key.startsWith('fw-'))
    assert.ok(entries.length > 0, `${scale} has fw token utilities`)
    for (const [key, value] of entries) {
      const names = variablesIn(value)
      assert.ok(names.length > 0, `${scale}.${key} reads a theme variable`)
      for (const name of names) used.add(name)
    }
  }
  for (const name of used) assert.ok(projected.has(name) || derived.has(name), `${name} is provided`)
  // Derived values are computed only from projected theme variables.
  for (const name of used) {
    if (projected.has(name)) continue
    const declarations = [...indexCss.matchAll(new RegExp(`${name}\\s*:\\s*([^;]+);`, 'g'))]
    assert.ok(declarations.length > 0, `${name} is declared`)
    for (const [, value] of declarations) {
      for (const source of variablesIn(value)) assert.ok(projected.has(source), `${name} derives from projected ${source}`)
    }
  }
})

test('size keys do not collide with fw colors', () => {
  const colors = new Set(Object.keys(config.theme.extend.colors.fw))
  for (const key of Object.keys(config.theme.extend.fontSize)) {
    assert.ok(!colors.has(key.replace(/^fw-/, '')), `text-${key} is only a font size`)
  }
})

test('token utilities compile to their theme variables', async () => {
  const classes = [
    'rounded-fw-md', 'rounded-fw-control', 'text-fw-small', 'text-fw-text-muted', 'text-fw-caption',
    'h-fw-control', 'h-fw-control-compact', 'min-h-fw-menu-item', 'shadow-fw-float', 'duration-fw',
  ]
  const result = await postcss([tailwind({ ...config, content: [{ raw: `<div class="${classes.join(' ')}"></div>`, extension: 'html' }], corePlugins: { ...config.corePlugins, preflight: false } })])
    .process('@tailwind utilities;', { from: undefined })
  const css = result.css.replace(/\s+/g, ' ')
  const rule = selector => {
    const match = css.match(new RegExp(`\\.${selector.replace(/[-]/g, '\\-')} \\{([^}]*)\\}`))
    assert.ok(match, `.${selector} is generated`)
    return match[1]
  }
  assert.match(rule('rounded-fw-md'), /border-radius: var\(--foxwarm-radius-medium-px\)/)
  assert.match(rule('rounded-fw-control'), /border-radius: var\(--foxwarm-control-radius-px\)/)
  assert.match(rule('text-fw-small'), /font-size: var\(--foxwarm-small-font-size-px\)/)
  assert.doesNotMatch(rule('text-fw-small'), /color/)
  assert.match(rule('text-fw-text-muted'), /color: var\(--foxwarm-color-text-muted\)/)
  assert.match(rule('text-fw-caption'), /font-size: var\(--foxwarm-caption-font-size\)/)
  assert.match(rule('h-fw-control'), /height: var\(--foxwarm-control-height-px\)/)
  assert.match(rule('h-fw-control-compact'), /height: var\(--foxwarm-control-compact-height\)/)
  assert.match(rule('min-h-fw-menu-item'), /min-height: var\(--foxwarm-menu-item-height\)/)
  assert.match(rule('shadow-fw-float'), /var\(--foxwarm-panel-shadow\)/)
  assert.match(rule('duration-fw'), /transition-duration: var\(--foxwarm-transition-ms\)/)
})

test('menu rows and compact controls grow on a coarse pointer', () => {
  const coarse = indexCss.match(/@media \(pointer: coarse\) \{\s*:root \{([^}]*)\}/)
  assert.ok(coarse, 'index.css has a coarse-pointer :root block')
  assert.match(coarse[1], /--foxwarm-menu-item-height:\s*44px/)
  assert.match(coarse[1], /--foxwarm-control-compact-height:\s*var\(--foxwarm-control-height-px\)/)
  assert.match(indexCss, /--foxwarm-menu-item-height:\s*32px/)
})
