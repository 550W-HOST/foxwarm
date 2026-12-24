// The Desktop package qualifications run only on Windows and macOS, and macOS not on pushes to
// testing. This finds a renamed label or selector of theirs on any push.
import testEnvironment from './test-process-env.cjs'
testEnvironment.initializeTestEnvironment()

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { macShell, windowsShell, webUi, webUiKeys } from '../../dotnet/scripts/desktop-ui.mjs'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const read = file => fs.readFileSync(path.join(repo, file), 'utf8')
const sources = (directory, skip) => fs.readdirSync(path.join(repo, directory), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && /\.(?:tsx?|css|html|cs|ps1)$/.test(entry.name))
  .map(entry => path.relative(repo, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/'))
  .filter(file => !skip.test(file)).map(read).join('\n')
const webUiSource = sources('packages/webui/src', /\/i18n\//)
const scripts = ['qualify-desktop-package.mjs', 'qualify-desktop-mac-package.mjs'].map(name => read('dotnet/scripts/' + name)).join('\n')

test('the WebUI still shows the catalog entries the Desktop qualifications read', () => {
  assert.equal(Object.keys(webUi).length, Object.keys(webUiKeys).length)
  for (const key of Object.values(webUiKeys)) assert(webUiSource.includes(`'${key}'`), `No component uses ${key}`)
})

for (const [directory, shell] of [['dotnet/Foxwarm.Desktop', windowsShell], ['dotnet/Foxwarm.Desktop.Mac', macShell]]) {
  test(`${directory} still has the text its Desktop qualification reads`, () => {
    const native = sources(directory, /\/(?:bin|obj)\//)
    for (const text of Object.values(shell)) assert(native.includes(`"${text}"`), `No source in ${directory} has "${text}"`)
  })
}

test('the selectors of the Desktop qualifications still exist in the WebUI', () => {
  const attributes = [
    ...scripts.matchAll(/\[(data-[a-z0-9-]+)/g),
  ].map(match => match[1])
  attributes.push(...[...scripts.matchAll(/\.dataset\.([A-Za-z]+)/g)]
    .map(match => 'data-' + match[1].replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())))
  const names = [...scripts.matchAll(/['" ][.#]((?:foxwarm|setup)-[a-z-]+)/g)].map(match => match[1])
  assert(attributes.length && names.length, 'No selectors were found in the qualification scripts')
  for (const name of new Set([...attributes, ...names])) assert(webUiSource.includes(name), `The WebUI has no ${name}`)
})
