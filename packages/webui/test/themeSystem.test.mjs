import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-theme-system-test-'))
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

after(async () => rm(tempDir, { recursive: true, force: true }))

class MemoryStorage {
  values = new Map()
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null }
  setItem(key, value) { this.values.set(key, String(value)) }
  removeItem(key) { this.values.delete(key) }
}

test('manifest validation is strict and rejects arbitrary style surface', () => {
  const candidate = structuredClone(theme.DEFAULT_THEME)
  candidate.selector = 'body { display: none }'
  candidate.variants.dark.colors.canvas = 'url(https://example.invalid/a)'
  delete candidate.variants.light.colors.text
  delete candidate.variants.light.colors.tool
  delete candidate.variants.light.composition
  const result = theme.validateThemeManifest(candidate)
  assert.equal(result.ok, false)
  assert.ok(result.errors.some(error => error.includes('theme.selector is not supported')))
  assert.ok(result.errors.some(error => error.includes('dark.colors.canvas')))
  assert.ok(result.errors.some(error => error.includes('light.colors.text')))
  assert.ok(result.errors.some(error => error.includes('light.colors.tool')))
  assert.ok(result.errors.some(error => error.includes('light.composition')))
})

test('custom themes cannot claim built-in namespace and exported console clones resolve equally', () => {
  const storage = new MemoryStorage()
  const reserved = structuredClone(theme.THEME_550A)
  const rejected = theme.installThemeFromJson(storage, theme.serializeThemeManifest(reserved))
  assert.equal(rejected.ok, false)
  assert.match(rejected.errors.join('\n'), /reserved/)

  for (const [index, builtin] of [theme.THEME_550A, theme.THEME_550A_MONO].entries()) {
    const clone = structuredClone(builtin)
    clone.id = `example.reimported-550a-${index}`
    clone.name = `Reimported ${builtin.name}`
    assert.equal(theme.installThemeFromJson(storage, theme.serializeThemeManifest(clone)).ok, true)
    const installed = theme.readThemeRegistry(storage).customThemes[index]
    assert.deepEqual(
      theme.themeVariantCssVariables(installed.variants.dark),
      theme.themeVariantCssVariables(builtin.variants.dark),
    )
  }
})

test('V2 preferences seed both V3 choices without migrating or erasing V2 custom files', () => {
  const storage = new MemoryStorage()
  const oldSelection = JSON.stringify({ version: 2, themeId: 'foxwarm.vector', colorMode: 'auto' })
  const oldCustom = JSON.stringify({ version: 2, themes: [{ schemaVersion: 2, id: 'example.old', name: 'Old theme' }] })
  storage.setItem('foxwarm_theme_selection_v2', oldSelection)
  storage.setItem('foxwarm_custom_themes_v2', oldCustom)
  assert.deepEqual(theme.readThemeSelection(storage), { version: 3, themeId: 'foxwarm.vector', lightThemeId: 'foxwarm.vector', darkThemeId: 'foxwarm.vector', colorMode: 'auto' })
  assert.equal(theme.readThemeRegistry(storage).customThemes.length, 0)
  assert.ok(theme.readThemeRegistry(storage).errors.some(error => error.includes('V2')))
  assert.equal(storage.getItem('foxwarm_custom_themes_v2'), oldCustom)
  storage.setItem('foxwarm_theme_selection_v2', JSON.stringify({ version: 2, themeId: 'foxwarm.default', colorMode: 'light' }))
  assert.equal(theme.readThemeSelection(storage).darkThemeId, 'foxwarm.vector')
})

test('Fox Den keeps reading text at 4.5:1 and its warning color apart from the accent', () => {
  const luminance = color => [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0)
  const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05)
  const hue = color => {
    const [r, g, b] = [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16))
    const max = Math.max(r, g, b), span = max - Math.min(r, g, b)
    return 60 * (max === r ? ((g - b) / span + 6) % 6 : max === g ? (b - r) / span + 2 : (r - g) / span + 4)
  }
  const den = theme.BUILTIN_THEMES.find(builtin => builtin.id === 'foxwarm.fox-den')
  for (const [mode, { colors }] of Object.entries(den.variants)) {
    const pairs = [
      ...['surface', 'surfaceRaised', 'surfaceSunken', 'canvas', 'sidebarSurface', 'tabBarSurface', 'hover', 'selected'].flatMap(surface => [['text', surface], ['textMuted', surface]]),
      ['accent', 'surface'], ['accent', 'sidebarSurface'], ['accentText', 'accent'], ['userText', 'userSurface'], ['codeText', 'codeSurface'],
      ...['info', 'success', 'warning', 'danger', 'tool'].flatMap(role => [[role, 'surface'], [role, `${role}Surface`]]),
      ...['Comment', 'String', 'Number', 'Keyword', 'Literal', 'Tag', 'Attribute', 'Property'].map(role => [`syntax${role}`, 'codeSurface']),
      ['diffAddedText', 'diffAddedSurface'], ['diffRemovedText', 'diffRemovedSurface'],
    ]
    for (const [foreground, background] of pairs) {
      const ratio = contrast(colors[foreground], colors[background])
      assert.ok(ratio >= 4.5, `${mode} ${foreground} on ${background}: ${ratio.toFixed(2)}`)
    }
    assert.ok(Math.abs(hue(colors.warning) - hue(colors.accent)) >= 20, `${mode} warning hue`)
  }
  // Only Fox Den asks for themed Markdown; other manifests keep their exported shape.
  for (const builtin of theme.BUILTIN_THEMES) {
    for (const variant of Object.values(builtin.variants)) assert.equal(variant.composition.markdown, builtin === den ? 'themed' : undefined, builtin.id)
  }
  assert.equal(theme.parseThemeManifestJson(theme.serializeThemeManifest(den)).value.variants.dark.composition.markdown, 'themed')
})

test('built-in themes meet the manifest contrast checks', () => {
  for (const builtin of theme.BUILTIN_THEMES) {
    const result = theme.validateThemeManifest(builtin)
    assert.equal(result.ok, true, builtin.id)
    assert.deepEqual(result.warnings, [], builtin.id)
  }
})
