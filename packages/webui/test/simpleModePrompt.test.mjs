import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'

// Simple mode's behaviour section names the places on the user's screen with their labels in
// both languages, `Label (标签)`. Each pair must be the English and Chinese text of one catalog
// key, so renaming a label without the prompt (or the reverse) fails here.

async function loadCatalog(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
  const module = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
  return module.default ?? module
}

const prompt = await readFile(new URL('../../../templates/agents/simple-mode.md', import.meta.url), 'utf8')
const en = await loadCatalog('../src/i18n/en/index.ts')
const zh = await loadCatalog('../src/i18n/zh-CN/index.ts')

/** Every message of a catalog by key, whatever the catalog's area nesting. */
function flatten(catalog) {
  const entries = {}
  const visit = value => {
    for (const [key, message] of Object.entries(value)) {
      if (typeof message === 'string') entries[key] = message
      else if (message && typeof message === 'object' && !key.includes('.')) visit(message)
    }
  }
  visit(catalog)
  return entries
}

const english = flatten(en)
const chinese = flatten(zh)
// Each Chinese label in parentheses follows its English label: the catalog key whose Chinese text
// it is and whose English text ends the words before it.
const pairs = [...prompt.matchAll(/\(([^()]*\p{Script=Han}[^()]*)\)/gu)].map(match => {
  const before = prompt.slice(0, match.index).trimEnd()
  const translation = match[1]
  const keys = Object.keys(chinese).filter(key => chinese[key] === translation && english[key] && before.endsWith(english[key]))
  const key = keys.sort((a, b) => english[b].length - english[a].length)[0]
  return { translation, key, label: key ? english[key] : null, context: before.slice(-48) }
})

test('each label pair in the behaviour section is one catalog key in English and Chinese', () => {
  assert.ok(pairs.length > 0)
  for (const pair of pairs) assert.ok(pair.key, `no catalog key reads "…${pair.context}" / "${pair.translation}"`)
})

test('the labels are those the sidebar and the account menu show', () => {
  const shown = ['simple.header.newTopic', 'simple.sidebar.background', 'simple.sidebar.reminders', 'simple.menu.model', 'simple.menu.chatApps', 'simple.menu.switchToFull']
  assert.deepEqual(pairs.map(pair => [pair.label, pair.translation]), shown.map(key => [english[key], chinese[key]]))
})
