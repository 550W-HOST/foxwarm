import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

globalThis.window = { location: { pathname: '/', origin: 'https://example.test' } }
globalThis.location = globalThis.window.location
const result = await build({ entryPoints: [new URL('../src/turnFiles.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
const { groupTurnFiles, shortFolder, turnFileKind, turnFileNames } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

const file = path => ({ nodeId: 'master', path })

test('what a reader can open leads, code follows, each in the order given', () => {
  const files = ['/w/a.ts', '/w/notes.md', '/w/package.json', '/w/chart.PNG', '/w/page.html'].map(file)
  const { readable, code } = groupTurnFiles(files)
  assert.deepEqual(readable.map(item => item.path), ['/w/notes.md', '/w/chart.PNG', '/w/page.html'])
  assert.deepEqual(code.map(item => item.path), ['/w/a.ts', '/w/package.json'])
  assert.deepEqual(turnFileNames(files), ['notes.md', 'chart.PNG'])
  assert.deepEqual(turnFileNames(['/w/a.ts', 'C:\\w\\b.md'].map(file)), ['b.md', 'a.ts'])
  assert.equal(turnFileKind('/w/report.pdf'), 'document')
  assert.equal(turnFileKind('/w/Dockerfile'), 'code')
})

test('a folder is shortened to its last two levels', () => {
  assert.equal(shortFolder('/home/me/project/docs/zh/guide.md'), '…/docs/zh/')
  assert.equal(shortFolder('/work/docs/guide.md'), '/work/docs/')
  assert.equal(shortFolder('C:\\Users\\me\\project\\docs\\a.md'), '…/project/docs/')
  assert.equal(shortFolder('guide.md'), '')
})
