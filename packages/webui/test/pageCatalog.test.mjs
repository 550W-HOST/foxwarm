// The page catalog global search shares with Management's own search (D-webui-global-search,
// pages): which pages a place offers, how a query matches them in the interface language and in
// English, their order, and when they go above the Sessions.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const src = new URL('../src/', import.meta.url).pathname
const result = await build({
  stdin: { contents: "export * from './pageCatalog'\nexport { setLocalePreference } from './i18n'\nexport { MANAGEMENT_SECTIONS, SIMPLE_SECTION_IDS } from './management/sections'\n", resolveDir: src, loader: 'ts' },
  bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' },
})
const { buildPageCatalog, matchPages, pageMatchTier, pagesLead, setLocalePreference, MANAGEMENT_SECTIONS, SIMPLE_SECTION_IDS } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

// A self-hosted workbench: every section but Members, Connected services and Agent transfers, Webhooks listed.
const workbench = (extra = {}) => buildPageCatalog({
  sections: MANAGEMENT_SECTIONS.filter(section => !['members', 'connections', 'transfers'].includes(section)),
  weixin: true, search: true, code: 'master · /work', ...extra,
})
const keys = (entries, query) => matchPages(entries, query).map(match => match.entry.key)
const top = (entries, query) => matchPages(entries, query)[0]

test('a place offers its own sections and only the settings whose controls exist there', () => {
  const pages = workbench()
  const all = pages.map(page => page.key)
  assert.ok(all.includes('section:models') && all.includes('section:logs') && all.includes('section:tasks'))
  assert.equal(all.includes('section:members'), false)
  assert.ok(all.includes('anchor:management.anchor.advisor'))
  assert.ok(all.includes('anchor:management.anchor.weixin'))
  // No platform models, transfers, time zone or mode switch here.
  for (const key of ['anchor:management.anchor.platform', 'anchor:management.anchor.importAgent', 'anchor:appearance.timeZone', 'anchor:appearance.interfaceMode']) assert.equal(all.includes(key), false, key)
  assert.deepEqual(pages.filter(page => page.kind === 'search' || page.kind === 'code').map(page => [page.key, page.hint]), [['search', undefined], ['code', 'master · /work']])
  assert.equal(pages.find(page => page.key === 'anchor:management.anchor.advisor').hint, 'Management Center › Models')

  const hosted = buildPageCatalog({ sections: MANAGEMENT_SECTIONS, platform: true, timeZone: true, exportAgents: true })
  const offered = hosted.map(page => page.key)
  assert.ok(offered.includes('anchor:management.anchor.platform') && offered.includes('anchor:appearance.timeZone') && offered.includes('anchor:management.anchor.exportAgent'))
  assert.equal(offered.includes('anchor:management.anchor.importAgent'), false)
  assert.equal(offered.includes('anchor:management.anchor.weixin'), false)
  assert.equal(offered.includes('search') || offered.includes('code'), false)
})

test('Simple mode offers its Settings under its own names, without the instance identity', () => {
  const pages = buildPageCatalog({ simple: true, sections: SIMPLE_SECTION_IDS, switchable: true })
  assert.deepEqual(pages.filter(page => page.kind === 'section').map(page => [page.section, page.label, page.hint]),
    [['models', 'Model', 'Settings'], ['channels', 'Chat apps', 'Settings'], ['appearance', 'Appearance', 'Settings'], ['notifications', 'Notifications', 'Settings']])
  assert.equal(pages.some(page => page.key === 'anchor:management.anchor.instanceName' || page.key === 'anchor:management.anchor.agentRules'), false)
  assert.ok(pages.some(page => page.key === 'anchor:appearance.interfaceMode'))
  assert.equal(pages.some(page => page.key === 'anchor:management.anchor.weixin'), false)
  // Where the status says Weixin sign-in exists, Simple mode offers it too.
  assert.ok(buildPageCatalog({ simple: true, sections: SIMPLE_SECTION_IDS, weixin: true }).some(page => page.key === 'anchor:management.anchor.weixin'))
  // The full mode's names find the same pages.
  assert.equal(top(pages, 'channels').entry.key, 'section:channels')
  assert.equal(top(pages, 'models').entry.key, 'section:models')
  assert.equal(top(pages, 'model').tier, 3)
})

test('pages match by name, then by a word of the name, then by keywords', () => {
  const pages = workbench()
  assert.deepEqual(top(pages, 'models'), { entry: pages.find(page => page.key === 'section:models'), tier: 3 })
  assert.equal(top(pages, '  MODELS ').tier, 3)
  assert.equal(top(pages, 'advisor model').entry.key, 'anchor:management.anchor.advisor')
  assert.equal(top(pages, 'advisor model').tier, 3)
  assert.deepEqual([top(pages, 'reasoning effort').entry.key, top(pages, 'reasoning effort').tier], ['anchor:management.anchor.effort', 3])
  assert.equal(top(pages, 'default child model').entry.key, 'anchor:management.anchor.childModel')
  assert.ok(keys(pages, 'subagent').includes('anchor:management.anchor.childModel'))
  assert.ok(keys(pages, 'thinking').includes('anchor:management.anchor.effort'))
  // A word start ranks above keywords; sections come before the settings inside them.
  assert.deepEqual(keys(pages, 'model').slice(0, 2), ['section:models', 'anchor:management.anchor.defaultModel'])
  assert.equal(pageMatchTier(pages.find(page => page.key === 'section:models'), 'mod'), 2)
  // Synonyms: every term starts a word of the names or keywords.
  assert.deepEqual(keys(pages, 'api key'), ['section:models'])
  assert.deepEqual(keys(pages, 'token'), ['section:usage', 'section:secrets'])
  assert.ok(keys(pages, 'provider').includes('section:models') && keys(pages, 'provider').includes('anchor:management.anchor.addProvider'))
  // Distinctive words of the section descriptions find their sections.
  for (const [query, key] of [['scripts', 'section:timers'], ['workspace', 'section:agents'], ['pairing', 'section:nodes'], ['chat', 'section:channels']]) assert.ok(keys(pages, query).includes(key), query)
  // The navigation's group names find their sections.
  assert.deepEqual(keys(pages, 'security'), ['section:authorization', 'section:secrets'])
  assert.equal(top(pages, 'search').entry.key, 'search')
  assert.equal(top(pages, 'vscode').entry.key, 'code')
  // Inside a word, a single letter or unrelated text finds nothing.
  assert.deepEqual(keys(pages, 'odels'), [])
  assert.deepEqual(keys(pages, 'm'), [])
  assert.deepEqual(keys(pages, 'invoice'), [])
})

test('an exact page name leads unless a Session of the answer has that name', () => {
  const pages = workbench()
  const models = matchPages(pages, 'models')
  assert.equal(pagesLead(models, [], 'models'), true)
  assert.equal(pagesLead(models, [{ id: 'main/refactor', displayName: 'Models refactor' }], 'models'), true)
  assert.equal(pagesLead(models, [{ id: 'main/x', displayName: 'Models' }], 'models'), false)
  assert.equal(pagesLead(models, [{ id: 'main/models' }], 'main/models'), false)
  assert.equal(pagesLead(models, [{ id: 'main/y', aliases: ['models'] }], 'models'), false)
  // A partial name never leads.
  assert.equal(pagesLead(matchPages(pages, 'model'), [], 'model'), false)
  assert.equal(pagesLead([], [], 'models'), false)
})

test('Chinese names match, and English names find pages in the Chinese interface', async () => {
  await setLocalePreference('zh-CN')
  try {
    const pages = workbench()
    const models = pages.find(page => page.key === 'section:models')
    assert.equal(models.label, '模型')
    assert.equal(models.hint, '管理中心')
    assert.deepEqual(top(pages, 'models'), { entry: models, tier: 3 })
    assert.deepEqual(top(pages, '模型'), { entry: models, tier: 3 })
    assert.equal(top(pages, '顾问模型').entry.key, 'anchor:management.anchor.advisor')
    assert.equal(top(pages, '顾问').tier, 2)
    assert.deepEqual([top(pages, '推理强度').entry.key, top(pages, '推理强度').tier], ['anchor:management.anchor.effort', 3])
    assert.equal(top(pages, '默认子会话模型').entry.key, 'anchor:management.anchor.childModel')
    assert.equal(top(pages, 'reasoning effort').entry.key, 'anchor:management.anchor.effort')
    assert.equal(pages.find(page => page.key === 'anchor:management.anchor.advisor').hint, '管理中心 › 模型')
    // Chinese text matches inside words; Chinese synonyms come from the catalog.
    assert.ok(keys(pages, '令牌').includes('section:secrets'))
    assert.equal(top(pages, '日志').entry.key, 'section:logs')
    assert.equal(top(pages, 'logs').entry.key, 'section:logs')
    assert.equal(top(pages, 'advisor').entry.key, 'anchor:management.anchor.advisor')
    for (const [query, key] of [['脚本', 'section:timers'], ['工作区', 'section:agents'], ['配对', 'section:nodes'], ['聊天', 'section:channels']]) assert.ok(keys(pages, query).includes(key), query)
  } finally {
    await setLocalePreference('en')
  }
})
