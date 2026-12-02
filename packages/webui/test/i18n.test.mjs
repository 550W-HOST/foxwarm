import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { checkCatalogs } from '../scripts/check-i18n.mjs'

const source = fileURLToPath(new URL('../src/i18n/index.ts', import.meta.url))

// Bundles the language runtime; `zhCatalog` replaces the Chinese catalog to exercise the fallback.
async function loadI18n(zhCatalog) {
  const plugins = zhCatalog ? [{
    name: 'partial-zh',
    setup(build) {
      build.onResolve({ filter: /^\.\/zh-CN$/ }, () => ({ path: 'partial-zh', namespace: 'fixture' }))
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `export default ${JSON.stringify(zhCatalog)}`, loader: 'js' }))
    },
  }] : []
  const result = await build({ entryPoints: [source], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent', plugins })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

test('every extracted area is translated, with the English placeholders, and every key is used', async () => {
  assert.deepEqual(await checkCatalogs(), [])
})

test('English is the default; placeholders and plural forms follow the English rules', async () => {
  const i18n = await loadI18n()
  assert.equal(i18n.getLocale(), 'en')
  assert.equal(i18n.t('sidebar.nav.system'), 'System')
  assert.equal(i18n.t('sessionList.showMore', { count: 5 }), 'Show 5 more')
  assert.equal(i18n.t('nodes.pendingApprovals', { count: 1 }), '1 pending approval')
  assert.equal(i18n.t('nodes.pendingApprovals', { count: 3 }), '3 pending approvals')
  assert.equal(i18n.t('sessionRow.question.open', { count: 1 }), 'Has an open question')
  assert.equal(i18n.t('sessionRow.question.open', { count: 2 }), 'Has 2 open questions')
})

test('a zh browser language selects Simplified Chinese; a stored choice wins over the browser', async () => {
  const { localeForLanguage, resolveLocale, parseLocalePreference } = await loadI18n()
  for (const language of ['zh', 'zh-CN', 'zh-TW', 'zh-Hant-HK', 'zh_SG', 'ZH-cn']) assert.equal(localeForLanguage(language), 'zh-CN', language)
  for (const language of ['en-US', 'en-GB', 'de-DE', 'ja', 'zhx', '', undefined]) assert.equal(localeForLanguage(language), 'en', String(language))
  assert.equal(resolveLocale('auto', ['zh-CN', 'en']), 'zh-CN')
  assert.equal(resolveLocale('auto', ['en-US', 'zh-CN']), 'en', 'only the preferred browser language counts')
  assert.equal(resolveLocale('auto', []), 'en')
  assert.equal(resolveLocale('en', ['zh-CN']), 'en')
  assert.equal(resolveLocale('zh-CN', ['en-US']), 'zh-CN')
  assert.equal(parseLocalePreference('zh-CN'), 'zh-CN')
  assert.equal(parseLocalePreference('fr'), 'auto')
  assert.equal(parseLocalePreference(null), 'auto')
})

test('switching to Chinese loads its catalog, notifies subscribers and falls back to English for missing keys', async () => {
  const i18n = await loadI18n({ 'sidebar.nav.system': '系统', 'nodes.pendingApprovals': '{count} 个节点待批准' })
  let notified = 0
  const unsubscribe = i18n.subscribeLocale(() => { notified += 1 })
  await i18n.setLocalePreference('zh-CN')
  assert.equal(i18n.getLocale(), 'zh-CN')
  assert.equal(i18n.getLocalePreference(), 'zh-CN')
  assert.ok(notified > 0)
  assert.equal(i18n.t('sidebar.nav.system'), '系统')
  assert.equal(i18n.t('nodes.pendingApprovals', { count: 1 }), '1 个节点待批准')
  assert.equal(i18n.t('sidebar.nav.tasks'), 'Tasks', 'missing translation falls back to English')
  assert.equal(i18n.t('sessionRow.question.open', { count: 1 }), 'Has an open question', 'the English fallback keeps English plural rules')
  await i18n.setLocalePreference('auto')
  assert.equal(i18n.getLocale(), 'en')
  unsubscribe()
})

test('formatting helpers use catalog words in both languages', async () => {
  const i18n = await loadI18n()
  const now = Date.UTC(2026, 11, 20, 12)
  const ago = minutes => now - minutes * 60_000
  assert.deepEqual([0.5, 5, 180, 2 * 1440].map(minutes => i18n.formatRelativeTime(ago(minutes), now)), ['Now', '5m ago', '3h ago', '2d ago'])
  assert.equal(i18n.formatRelativeTime(0, now), '')
  assert.deepEqual([0.3, 5, 180, 2 * 1440].map(minutes => i18n.formatAge(ago(minutes), now)), ['now', '5m', '3h', '2d'])
  assert.equal(i18n.formatAge(0, now), '')
  assert.deepEqual([12_000, 303_000, 3_900_000].map(i18n.formatDuration), ['12s', '5m 3s', '1h 5m'])
  assert.equal(i18n.formatCount(12345), '12,345')
  const moment = Date.UTC(2026, 0, 2, 3, 4, 5)
  assert.equal(i18n.formatDateTime(moment), new Date(moment).toLocaleString('en-US'), 'the default matches toLocaleString')

  await i18n.setLocalePreference('zh-CN')
  assert.deepEqual([0.5, 5, 180, 2 * 1440].map(minutes => i18n.formatRelativeTime(ago(minutes), now)), ['刚刚', '5 分钟前', '3 小时前', '2 天前'])
  assert.equal(i18n.formatRelativeTime(ago(20 * 1440), now), '11月30日')
  assert.deepEqual([12_000, 303_000, 3_900_000].map(i18n.formatDuration), ['12 秒', '5 分 3 秒', '1 小时 5 分'])
  assert.equal(i18n.formatDateTime(moment), new Date(moment).toLocaleString('zh-CN'))
  await i18n.setLocalePreference('auto')
})
