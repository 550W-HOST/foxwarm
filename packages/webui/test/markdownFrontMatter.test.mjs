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
  assert.equal(frontMatterAsCode('---\n"name": "-"\nrun:\n  entry: x.py\n---\nBody'), '```yaml\n"name": "-"\nrun:\n  entry: x.py\n```\n\nBody')
})

test('the block ends at the first line --- after the opening one', () => {
  assert.equal(frontMatterAsCode('---\nname: a\n---\n# Body\n\n---\nMore'), '```yaml\nname: a\n```\n\n# Body\n\n---\nMore')
  // An empty block is dropped and the body stays whole.
  assert.equal(frontMatterAsCode('---\n---\n# Body\n\n---\nMore'), '# Body\n\n---\nMore')
  assert.equal(frontMatterAsCode('---\r\n\r\n---\r\nBody'), 'Body')
})

test('a leading thematic break without a key line is not front matter', () => {
  for (const text of ['---\n# Body\n\n---\nMore', '---\nJust a line\n---\n', '---\n- item\n---\nBody']) assert.equal(frontMatterAsCode(text), text)
})

test('a fence inside the front matter gets a longer fence, also for very long runs', () => {
  assert.equal(frontMatterAsCode('---\nexample: ```x```\n---\nBody'), '````yaml\nexample: ```x```\n````\n\nBody')
  // Far more backtick runs than a spread argument list allows.
  const many = 'description: "' + '`a'.repeat(150_000) + '````"'
  const rendered = frontMatterAsCode(`---\n${many}\n---\nBody`)
  assert(rendered.startsWith('`````yaml\n') && rendered.endsWith('\n`````\n\nBody'))
})

test('text without a leading block is unchanged', () => {
  for (const text of ['# Title\n\n---\nname: a\n---\n', ' ---\nname: a\n---\n', '---\nname: a\n', 'Plain text', '']) assert.equal(frontMatterAsCode(text), text)
})
