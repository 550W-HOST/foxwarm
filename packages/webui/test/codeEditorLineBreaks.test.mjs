import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const webuiRoot = path.resolve(new URL('..', import.meta.url).pathname)
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'foxwarm-code-editor-line-breaks-'))
after(() => rm(tempDir, { recursive: true, force: true }))

const outfile = path.join(tempDir, 'lineBreaks.mjs')
await build({ entryPoints: [path.join(webuiRoot, 'src/codeEditor/lineBreaks.ts')], outfile, bundle: true, platform: 'node', format: 'esm' })
const { lineBreakOf, normalizeLineBreaks } = await import(pathToFileURL(outfile).href)

test('the line break style is the one most lines end with', () => {
  assert.equal(lineBreakOf('a\r\nb\r\nc\n'), '\r\n')
  assert.equal(lineBreakOf('a\nb\nc\r\n'), '\n')
  assert.equal(lineBreakOf('a\nb\nc\r\n', '\r\n'), '\n', 'one CRLF among LF lines does not switch the file')
  assert.equal(lineBreakOf('a\r\nb\r\nc\n', '\n'), '\r\n')
})

test('text without a majority keeps the style already known for the document', () => {
  // A cleared document, then undo: the empty value in between keeps CRLF.
  assert.equal(lineBreakOf('', '\r\n'), '\r\n')
  assert.equal(lineBreakOf('single line', '\r\n'), '\r\n')
  assert.equal(lineBreakOf('a\nb\r\n', '\r\n'), '\r\n')
  assert.equal(lineBreakOf('a\nb\r\n', '\n'), '\n')
  // An unknown initial style is LF.
  assert.equal(lineBreakOf(''), '\n')
  assert.equal(lineBreakOf('one line'), '\n')
})

test('the editor text uses LF', () => {
  assert.equal(normalizeLineBreaks('a\r\nb\rc\nd'), 'a\nb\nc\nd')
})
