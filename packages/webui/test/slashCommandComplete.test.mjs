// Whether slash text is a whole command Enter can run, over trees shaped like `/api/commands`
// with the registry's order of verbs (clear-parent before clear, compact-threshold before compact).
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
const { isSlashCommandComplete, getSlashCommandCompletion, defaultSlashSuggestionIndex, slashEnterRunsCommand } = await import(pathToFileURL(bundledPath).href)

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
    literal('clear-parent', { usage: '/session clear-parent' }),
    literal('new', { usage: '/session new' }),
    literal('clear', { usage: '/session clear' }),
    literal('clear-reasoning', { usage: '/session clear-reasoning' }),
    literal('compact-threshold', { usage: '/session compact-threshold [<value>]', children: [placeholder('[<value>]')] }),
    literal('compact', { usage: '/session compact [<keep-percent>]', children: [placeholder('[<keep-percent>]')] }),
  ] } },
  { name: '/model', usage: '/model [<model>] [--effort <text>]', autocomplete: { children: [
    literal('--effort', { children: [literal('low'), literal('high')] }), placeholder('[<model>]', [literal('--effort', { children: [literal('low'), literal('high')] })]),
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
    '/session list --count', '/session list --scope', '/session list --unknown', '/compact --to', '/Session list', '/nope', 'session list', '/session list\nmore',
    '/session list --scope c', '/session list --scope=', '/session list --scope=c', '/model --effort h', '/model wire --effort hi', '/session list --count='])
    assert.equal(complete(text), false, text)
  for (const text of ['/session list --scope current-agent', '/session list --scope=all', '/model --effort high', '/model wire --effort low'])
    assert.equal(complete(text), true, text)
})

// What Enter does with the menu as the user sees it: the highlight after a text change, then Enter.
const enter = (text, { arrows = 0 } = {}) => {
  const completion = getSlashCommandCompletion(text, commands)
  const done = complete(text)
  let index = defaultSlashSuggestionIndex(completion, done)
  for (let step = 0; step < arrows; step++) index = (index + 1) % completion.suggestions.length
  const highlighted = completion.suggestions[index]?.label ?? null
  return { highlighted, action: slashEnterRunsCommand(completion, done, index, arrows > 0) ? 'run' : 'apply' }
}

test('Enter runs only the command that is highlighted', () => {
  assert.deepEqual(enter('/session clear'), { highlighted: 'clear', action: 'run' })
  assert.deepEqual(enter('/session compact'), { highlighted: 'compact', action: 'run' })
  assert.deepEqual(enter('/session list'), { highlighted: 'list', action: 'run' })
  assert.deepEqual(enter('/compact'), { highlighted: '/compact', action: 'run' })
  // After a whole command and a space nothing is highlighted, and Enter runs the command.
  assert.deepEqual(enter('/session list '), { highlighted: null, action: 'run' })
  // A suggestion chosen with the arrow keys, an unfinished word or value, and a noun are applied.
  assert.deepEqual(enter('/session clear', { arrows: 1 }), { highlighted: 'clear-reasoning', action: 'apply' })
  assert.deepEqual(enter('/session list ', { arrows: 1 }), { highlighted: '--count', action: 'apply' })
  assert.deepEqual(enter('/session cl'), { highlighted: 'clear-parent', action: 'apply' })
  assert.deepEqual(enter('/session list --scope c'), { highlighted: 'current-agent', action: 'apply' })
  assert.deepEqual(enter('/session'), { highlighted: '/session', action: 'apply' })
})
