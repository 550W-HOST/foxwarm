import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadModule() {
  const result = await build({
    entryPoints: [new URL('../src/terminalVirtualKeyboard.ts', import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const modes = applicationCursorKeysMode => ({ applicationCursorKeysMode })
const mods = (ctrl = false, alt = false, shift = false) => ({ ctrl, alt, shift })

test('cursor keys honor application mode only when unmodified and encode combined modifiers', async () => {
  const { encodeTerminalVirtualKey } = await loadModule()
  const up = { kind: 'special', value: 'ArrowUp' }
  assert.equal(encodeTerminalVirtualKey(up, mods(), modes(false)), '\x1b[A')
  assert.equal(encodeTerminalVirtualKey(up, mods(), modes(true)), '\x1bOA')
  assert.equal(encodeTerminalVirtualKey(up, mods(true, true, true), modes(true)), '\x1b[1;8A')
  assert.equal(encodeTerminalVirtualKey({ kind: 'special', value: 'Home' }, mods(false, true), modes(false)), '\x1b[1;3H')
})

test('navigation, editing, tab, backspace, enter, escape, and F1-F12 use VT sequences', async () => {
  const { encodeTerminalVirtualKey } = await loadModule()
  const encode = (value, modifiers = mods()) => encodeTerminalVirtualKey({ kind: 'special', value }, modifiers, modes(false))
  assert.equal(encode('PageUp'), '\x1b[5~')
  assert.equal(encode('PageDown', mods(true)), '\x1b[6;5~')
  assert.equal(encode('Insert', mods(false, true, true)), '\x1b[2;4~')
  assert.equal(encode('Delete', mods(true, true, true)), '\x1b[3;8~')
  assert.equal(encode('Tab', mods(false, false, true)), '\x1b[Z')
  assert.equal(encode('Backspace', mods(true, true)), '\x1b\x08')
  assert.equal(encode('Enter', mods(false, true)), '\x1b\r')
  assert.equal(encode('Escape', mods(false, true)), '\x1b\x1b')
  const expected = ['\x1bOP', '\x1bOQ', '\x1bOR', '\x1bOS', '\x1b[15~', '\x1b[17~', '\x1b[18~', '\x1b[19~', '\x1b[20~', '\x1b[21~', '\x1b[23~', '\x1b[24~']
  assert.deepEqual(Array.from({ length: 12 }, (_, index) => encode(`F${index + 1}`)), expected)
  assert.equal(encode('F1', mods(true, true, true)), '\x1b[1;8P')
  assert.equal(encode('F12', mods(true, true, true)), '\x1b[24;8~')
})
