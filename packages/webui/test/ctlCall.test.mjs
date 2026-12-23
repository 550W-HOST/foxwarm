import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = await mkdtemp(join(tmpdir(), 'ctl-call-'))
// Every bundle loads before the first test is registered: the root test starts running registered
// tests at once, and once they finish this hook runs, even while a later top-level load still writes.
after(() => rm(dir, { recursive: true, force: true }))
const load = async (entry, name, plugins = []) => {
  const file = join(dir, name)
  await build({ entryPoints: [new URL(entry, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', outfile: file, logLevel: 'silent', plugins })
  return import(pathToFileURL(file).href)
}
// The production bundle carries the registry without help text (build/ctlRegistry.ts).
const { slimCtlRegistry } = await load('../build/ctlRegistry.ts', 'slim.mjs')
const slim = { name: 'slim', setup(b) { b.onLoad({ filter: /CtlCommands\.json$/ }, async args => ({ contents: JSON.stringify(slimCtlRegistry(JSON.parse(await readFile(args.path, 'utf8')))), loader: 'json' })) } }
const corpus = JSON.parse(await readFile(new URL('../../../dotnet/Foxwarm.Tests/Tools/Fixtures/ctl-conformance.json', import.meta.url), 'utf8'))
globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' } }
const { ctlDescriptor, ctlConcrete, ctlSummary } = await load('../src/ctlCall.ts', 'ctl.mjs')
const slimCtl = await load('../src/ctlCall.ts', 'ctl-slim.mjs', [slim])

// The same corpus is checked by the C# parser (CtlCommandTests.Conformance_corpus_matches_the_parser).
test('display parser matches the shared conformance corpus with the full and bundled registry', () => {
  for (const parser of [ctlDescriptor, slimCtl.ctlDescriptor]) {
    for (const item of corpus.cases) {
      const args = { command: item.command, ...(item.values ? { values: item.values } : {}) }
      assert.deepEqual(parser(args) ?? null, item.descriptor, item.command)
    }
  }
})

test('double quotes take shell escapes and keep every other backslash', () => {
  const content = quoted => ctlDescriptor({ command: `memory write a.md "${quoted}"` }).args.content
  assert.equal(content(String.raw`has \`x=1\``), 'has `x=1`')
  assert.equal(content(String.raw`\$HOME \"q\" \\`), '$HOME "q" \\')
  assert.equal(content(String.raw`\n \d+ \' C:\work\a`), String.raw`\n \d+ \' C:\work\a`)
})

test('a ctl summary is shown unless the tool it runs states its own', () => {
  const exec = (own, summary) => ({ name: 'ctl', args: { command: 'tool call node:worker/exec --args @args', values: { args: { command: 'make', ...(own ? { summary: own } : {}) } }, ...(summary !== undefined ? { summary } : {}) } })
  assert.equal(ctlSummary(exec(undefined, 'Run make')), 'Run make')
  assert.equal(ctlSummary(exec('Build the project', 'Run make')), undefined)
  assert.equal(ctlSummary(exec(undefined, '  ')), undefined)
  assert.equal(ctlSummary(exec(undefined)), undefined)
  // An MCP tool's own summary argument is not a stated summary.
  assert.equal(ctlSummary({ name: 'ctl', args: { command: 'tool call mcp:server/exec --args @args', values: { args: { summary: 'MCP text' } }, summary: 'Ask the server' } }), 'Ask the server')
  assert.equal(ctlSummary({ name: 'ctl', args: { command: 'skill load code-index', summary: 'Load the skill' } }), 'Load the skill')
  assert.equal(ctlSummary({ name: 'ctl', args: { command: 'node --help', summary: 'Look up flags' } }), 'Look up flags')
  assert.equal(ctlSummary({ name: 'exec', args: { command: 'make', summary: 'Build' } }), undefined)
  // While the call streams, the summary appears once its string is received.
  assert.equal(ctlSummary({ name: 'ctl', args: '{"command":"timer list","summary":"Show tim' }), 'Show tim')
  // The stored summary never changes the call it runs.
  assert.deepEqual(ctlConcrete(exec(undefined, 'Run make')).args, { command: 'make' })
})
