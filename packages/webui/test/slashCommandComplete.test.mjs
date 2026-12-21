// Whether slash text is a whole command Enter can run, over trees shaped like `/api/commands`.
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

const webuiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bundledPath = path.join(await mkdtemp(path.join(tmpdir(), 'foxwarm-slash-complete-')), 'chatShared.mjs')
await esbuild.build({ entryPoints: [path.join(webuiRoot, 'src/components/chatShared.tsx')], outfile: bundledPath, bundle: true, format: 'esm', platform: 'node', target: 'node20', logLevel: 'silent' })
const { isSlashCommandComplete } = await import(pathToFileURL(bundledPath).href)

const literal = (value, extra = {}) => ({ value, kind: 'literal', ...extra })
const placeholder = (value, children) => ({ value, kind: 'placeholder', ...(children ? { children } : {}) })
const listOptions = () => [
  literal('--count', { children: [placeholder('[<count>]')] }),
  literal('--scope', { children: [literal('current-agent'), literal('all')] }),
]
const commands = [
  { name: '/session', usage: null, autocomplete: { children: [
    literal('list', { usage: '/session list [<query>]', children: [...listOptions(), placeholder('[<query>]', listOptions())] }),
    literal('rename', { usage: '/session rename <name>', children: [placeholder('<name>')] }),
    literal('new', { usage: '/session new' }),
    literal('clear', { usage: '/session clear' }),
    literal('clear-parent', { usage: '/session clear-parent' }),
  ] } },
  { name: '/compact', usage: '/compact [<keep-percent>] [--[no-]tools]', autocomplete: { children: [literal('--tools'), placeholder('[<keep-percent>]', [literal('--tools')])] } },
  { name: '/btw', usage: '/btw <message...>', autocomplete: { children: [placeholder('<message...>')] } },
  { name: '/help', usage: '/help [noun] [verb]', autocomplete: { children: [literal('session', { children: [literal('list')] })] } },
]
const complete = text => isSlashCommandComplete(text, commands)

test('whole commands are complete', () => {
  for (const text of ['/session list', '/session list ', '/session new', '/session clear', '/compact', '/compact 50', '/compact --tools',
    '/session list fox', '/session list --count 5', '/session list --scope=all', '/session list fox --scope all',
    '/session rename Trip', '/btw what about the tests?', '/help', '/help session list'])
    assert.equal(complete(text), true, text)
})

test('a noun, a partial word, a missing argument or option value is not complete', () => {
  for (const text of ['/session', '/session ', '/session li', '/sess', '/session rename', '/session rename ', '/btw',
    '/session list --count', '/session list --scope', '/session list --unknown', '/compact --to', '/Session list', '/nope', 'session list', '/session list\nmore'])
    assert.equal(complete(text), false, text)
})
