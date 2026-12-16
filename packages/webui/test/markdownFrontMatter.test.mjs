import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const result = await build({
  entryPoints: [fileURLToPath(new URL('../src/markdownFrontMatter.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
})
const { frontMatterAsCode } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

test('a leading front matter block renders as YAML code', () => {
  assert.equal(frontMatterAsCode('---\nname: notes\ndescription: Keep notes.\n---\n\n# Notes\n'), '```yaml\nname: notes\ndescription: Keep notes.\n```\n\n\n# Notes\n')
  assert.equal(frontMatterAsCode('---\r\nname: a\r\n---\r\nBody'), '```yaml\nname: a\n```\n\nBody')
  assert.equal(frontMatterAsCode('---\nname: a\n---'), '```yaml\nname: a\n```\n\n')
})

test('a fence inside the front matter gets a longer fence', () => {
  assert.equal(frontMatterAsCode('---\nexample: ```x```\n---\nBody'), '````yaml\nexample: ```x```\n````\n\nBody')
})

test('text without a leading block is unchanged', () => {
  for (const text of ['# Title\n\n---\nname: a\n---\n', ' ---\nname: a\n---\n', '---\nname: a\n', 'Plain text', '']) assert.equal(frontMatterAsCode(text), text)
})
