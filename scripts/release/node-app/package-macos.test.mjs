import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LOCALIZATIONS, PRIVACY_PURPOSE_KEYS } from './package-macos.mjs'

const project = fileURLToPath(new URL('../../../dotnet/Foxwarm.NodeApp.Mac/', import.meta.url))

// The bundle check runs only on macOS; the sources are checked here.
test('every privacy-prompt purpose line is in Info.plist and in every localization', () => {
  const plist = fs.readFileSync(path.join(project, 'Info.plist'), 'utf8')
  const plistKeys = [...plist.matchAll(/<key>(NS\w+UsageDescription)<\/key><string>([^<]+)<\/string>/g)]
  assert.deepEqual(plistKeys.map(match => match[1]).toSorted(), PRIVACY_PURPOSE_KEYS.toSorted())
  for (const language of LOCALIZATIONS) {
    const strings = fs.readFileSync(path.join(project, `Localization/${language}.lproj/InfoPlist.strings`), 'utf8')
    const entries = new Map([...strings.matchAll(/^"(NS\w+UsageDescription)" = "([^"]+)";$/gm)].map(match => [match[1], match[2]]))
    assert.deepEqual([...entries.keys()].toSorted(), PRIVACY_PURPOSE_KEYS.toSorted(), language)
    if (language === 'en') for (const [, key, text] of plistKeys) assert.equal(entries.get(key), text, key)
  }
})
