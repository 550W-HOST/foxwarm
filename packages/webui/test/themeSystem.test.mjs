import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
  const candidate = structuredClone(theme.THEME_CLASSIC)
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
  assert.deepEqual(theme.readThemeSelection(storage), { version: 3, themeId: 'foxwarm.vector', lightThemeId: 'foxwarm.vector', darkThemeId: 'foxwarm.vector', separateThemes: false, colorMode: 'auto' })
  assert.equal(theme.readThemeRegistry(storage).customThemes.length, 0)
  assert.ok(theme.readThemeRegistry(storage).errors.some(error => error.includes('V2')))
  assert.equal(storage.getItem('foxwarm_custom_themes_v2'), oldCustom)
  storage.setItem('foxwarm_theme_selection_v2', JSON.stringify({ version: 2, themeId: 'foxwarm.default', colorMode: 'light' }))
  assert.equal(theme.readThemeSelection(storage).darkThemeId, 'foxwarm.vector')
})

const KEY = 'foxwarm_theme_selection_v3'
const selection = (lightThemeId, darkThemeId, extra = {}) => ({ version: 3, themeId: lightThemeId, lightThemeId, darkThemeId, separateThemes: lightThemeId !== darkThemeId, colorMode: 'auto', ...extra })

test('Foxwarm is the default and first; the former Default keeps its ID as Classic', () => {
  assert.equal(theme.DEFAULT_THEME_ID, 'foxwarm.foxwarm')
  assert.deepEqual(theme.BUILTIN_THEMES.slice(0, 2).map(({ id, name }) => [id, name]), [['foxwarm.foxwarm', 'Foxwarm'], ['foxwarm.default', 'Classic']])
  const storage = new MemoryStorage()
  assert.deepEqual(theme.readThemeSelection(storage), selection('foxwarm.foxwarm', 'foxwarm.foxwarm'))
  assert.equal(storage.getItem(KEY), null, 'an unmade choice is not stored')
  storage.setItem('themeMode', 'dark')
  assert.equal(theme.readThemeSelection(storage).colorMode, 'dark')
  assert.equal(storage.getItem(KEY), null)
})

test('the first theme setting migrates: its default is Classic, not the new default', () => {
  for (const [style, id] of [['default', 'foxwarm.default'], ['550a', 'foxwarm.550a']]) {
    const storage = new MemoryStorage()
    storage.setItem('foxwarm_ui_theme_style_v1', style)
    storage.setItem('themeMode', 'dark')
    const migrated = selection(id, id, { colorMode: 'dark' })
    assert.deepEqual(theme.readThemeSelection(storage), migrated)
    assert.deepEqual(JSON.parse(storage.getItem(KEY)), migrated)
  }
  const unknown = new MemoryStorage()
  unknown.setItem('foxwarm_ui_theme_style_v1', 'other')
  assert.equal(theme.readThemeSelection(unknown).lightThemeId, 'foxwarm.foxwarm')
  assert.equal(unknown.getItem(KEY), null)
})

test('stored V3 selections keep their themes; two different ones mean separate themes', () => {
  const storage = new MemoryStorage()
  const read = value => { storage.setItem(KEY, JSON.stringify(value)); return theme.readThemeSelection(storage) }
  const old = (light, dark) => ({ version: 3, themeId: light, lightThemeId: light, darkThemeId: dark, colorMode: 'auto' })
  assert.deepEqual(read(old('foxwarm.default', 'foxwarm.default')), selection('foxwarm.default', 'foxwarm.default'))
  assert.deepEqual(read(old('foxwarm.default', 'foxwarm.fox-den')), selection('foxwarm.default', 'foxwarm.fox-den'))
  // The option outlives picking the same theme on both sides.
  const same = selection('foxwarm.paper', 'foxwarm.paper', { separateThemes: true })
  assert.equal(theme.writeThemeSelection(storage, same), true)
  assert.deepEqual(theme.readThemeSelection(storage), same)
})

test('one theme serves both modes until they are separated', () => {
  const update = (current, change, { dark = false, shown = dark ? current.darkThemeId : current.lightThemeId } = {}) =>
    theme.updateThemeSelection(current, change, { systemPrefersDark: dark, displayedThemeId: shown })
  const ids = value => [value.lightThemeId, value.darkThemeId, value.separateThemes, value.themeId]
  const one = selection('foxwarm.foxwarm', 'foxwarm.foxwarm')
  for (const change of [{ lightThemeId: 'foxwarm.paper' }, { darkThemeId: 'foxwarm.paper' }, { themeId: 'foxwarm.paper' }])
    for (const colorMode of ['auto', 'light', 'dark'])
      assert.deepEqual(ids(update({ ...one, colorMode }, change)), ['foxwarm.paper', 'foxwarm.paper', false, 'foxwarm.paper'], JSON.stringify([change, colorMode]))
  const separate = update(one, { separateThemes: true })
  assert.deepEqual(ids(separate), ['foxwarm.foxwarm', 'foxwarm.foxwarm', true, 'foxwarm.foxwarm'])
  const pair = update(separate, { darkThemeId: 'foxwarm.fox-den' })
  assert.deepEqual(ids(pair), ['foxwarm.foxwarm', 'foxwarm.fox-den', true, 'foxwarm.foxwarm'])
  assert.deepEqual(ids(update({ ...pair, colorMode: 'dark' }, { themeId: 'foxwarm.vector' })), ['foxwarm.foxwarm', 'foxwarm.vector', true, 'foxwarm.vector'])
  assert.deepEqual(ids(update(pair, { colorMode: 'dark' })), ['foxwarm.foxwarm', 'foxwarm.fox-den', true, 'foxwarm.fox-den'])
  // Joining them keeps what is on screen, including the default shown for an uninstalled choice.
  assert.deepEqual(ids(update(pair, { separateThemes: false })), ['foxwarm.foxwarm', 'foxwarm.foxwarm', false, 'foxwarm.foxwarm'])
  assert.deepEqual(ids(update(pair, { separateThemes: false }, { dark: true })), ['foxwarm.fox-den', 'foxwarm.fox-den', false, 'foxwarm.fox-den'])
  assert.deepEqual(ids(update(selection('example.gone', 'foxwarm.paper'), { separateThemes: false }, { shown: 'foxwarm.foxwarm' })), ['foxwarm.foxwarm', 'foxwarm.foxwarm', false, 'foxwarm.foxwarm'])
  // A mode change alone does not rewrite a choice that is not installed here.
  assert.deepEqual(ids(update(selection('example.gone', 'example.gone'), { colorMode: 'dark' })), ['example.gone', 'example.gone', false, 'example.gone'])
})

test('deleting a chosen theme falls back to the default only where it was used', () => {
  assert.deepEqual(theme.withoutTheme(selection('example.mine', 'example.mine'), 'example.mine'), selection('foxwarm.foxwarm', 'foxwarm.foxwarm'))
  assert.deepEqual(theme.withoutTheme(selection('foxwarm.paper', 'example.mine'), 'example.mine'), selection('foxwarm.paper', 'foxwarm.foxwarm'))
})

test('colors written outside the manifest match the default theme', async () => {
  const { light, dark } = Object.fromEntries(Object.entries(theme.THEME_FOXWARM.variants).map(([mode, variant]) => [mode, variant.colors]))
  const read = file => readFile(path.join(webuiRoot, file), 'utf8')
  for (const file of ['index.html', 'src/login.html', 'src/accounts/index.html', 'public/login.html'])
    assert.ok((await read(file)).includes(`<meta name="theme-color" content="${light.canvas}"`), file)
  const manifest = JSON.parse(await read('public/manifest.json'))
  assert.deepEqual([manifest.background_color, manifest.theme_color], [light.canvas, light.canvas])
  assert.ok((await read('src/boot.css')).includes(`var(--foxwarm-color-canvas, ${light.canvas})`))
  assert.ok((await read('src/boot.css')).includes(`var(--foxwarm-color-text, ${light.text})`))
  assert.ok((await read('src/components/FoxLoaders.css')).includes(`var(--foxwarm-app-background, ${light.canvas})`))
  const login = (await read('src/login.css')).split('@media (prefers-color-scheme: dark)')
  const names = ['canvas', 'surface', 'text', 'textStrong', 'textMuted', 'accent', 'accentText', 'border', 'danger']
  for (const [index, colors] of [light, dark].entries()) for (const name of names) {
    const variable = `--foxwarm-color-${name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}: ${colors[name]};`
    assert.ok(login[index].split('} }')[0].includes(variable), `login.css ${index ? 'dark' : 'light'} ${variable}`)
  }
  const code = await readFile(path.join(webuiRoot, '../../dotnet/Foxwarm/Code/CodeWorkbench.cs'), 'utf8')
  assert.ok(code.includes(`background-color:${light.canvas}}`) && code.includes(`background-color:${dark.canvas}}`))
})

const luminance = color => [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16) / 255)
  .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0)
const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05)

test('the default theme keeps text at 4.5:1 on every surface it is used on', () => {
  for (const [mode, { colors }] of Object.entries(theme.THEME_FOXWARM.variants)) {
    const pairs = [
      ...['surface', 'surfaceRaised', 'surfaceSunken', 'canvas', 'input', 'hover', 'selected'].flatMap(surface => [['text', surface], ['textMuted', surface], ['accent', surface]]),
      ['accentText', 'accent'], ['accentText', 'accentMuted'], ['userText', 'userSurface'], ['codeText', 'codeSurface'], ['assistantCodeText', 'assistantCodeSurface'],
      ...['info', 'success', 'warning', 'danger', 'tool'].flatMap(role => [[role, 'surface'], [role, 'canvas'], [role, `${role}Surface`], [role, `${role}SurfaceStrong`]]),
      ...['Comment', 'String', 'Number', 'Keyword', 'Literal', 'Tag', 'Attribute', 'Property'].flatMap(role => [[`syntax${role}`, 'codeSurface'], [`syntax${role}`, 'assistantCodeSurface']]),
      ...['Added', 'Removed'].flatMap(side => [[`diff${side}Text`, `diff${side}Surface`], [`diff${side}Text`, `diff${side}SurfaceStrong`]]),
    ]
    for (const [foreground, background] of pairs) {
      const ratio = contrast(colors[foreground], colors[background])
      assert.ok(ratio >= 4.5, `${mode} ${foreground} on ${background}: ${ratio.toFixed(2)}`)
    }
  }
})

test('Fox Den keeps reading text at 4.5:1 and its warning color apart from the accent', () => {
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
  // The warm themes ask for themed Markdown; other manifests keep their exported shape.
  const themed = ['foxwarm.foxwarm', 'foxwarm.fox-den', 'foxwarm.paper']
  for (const builtin of theme.BUILTIN_THEMES) {
    for (const variant of Object.values(builtin.variants)) assert.equal(variant.composition.markdown, themed.includes(builtin.id) ? 'themed' : undefined, builtin.id)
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
