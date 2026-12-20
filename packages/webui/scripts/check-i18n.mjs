#!/usr/bin/env node
// Checks the WebUI message catalogs (src/i18n):
// - every English area file `en/<area>.ts` has keys starting with `<area>.` and a translation
//   file `zh-CN/<area>.ts`; both index files include every area;
// - each translation has exactly the English keys (missing and extra keys are reported);
// - a translation uses the same `{placeholders}` as the English message;
// - every English key is referenced literally somewhere in the WebUI source;
// - zh-CN/commands.json translates the current user copy of the ctl registry.
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const webuiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const i18nRoot = path.join(webuiRoot, 'src/i18n')
const TRANSLATIONS = ['zh-CN']

async function load(file) {
  const result = await build({ entryPoints: [file], bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent' })
  const module = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
  return module.default
}

const forms = message => typeof message === 'string' ? [message] : Object.values(message)
const placeholders = message => [...new Set(forms(message).flatMap(text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1])))].sort()

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(entries.map(entry => {
    const file = path.join(directory, entry.name)
    // The catalogs themselves don't count as uses.
    if (entry.isDirectory()) return path.dirname(file) === i18nRoot ? [] : sourceFiles(file)
    return /\.(tsx?)$/.test(entry.name) ? [file] : []
  }))
  return nested.flat()
}

/** All problems found, as readable lines; empty when the catalogs are consistent. */
async function checkCatalogs() {
  const problems = []
  const areas = (await readdir(path.join(i18nRoot, 'en'))).filter(name => name.endsWith('.ts') && name !== 'index.ts').map(name => name.slice(0, -3)).sort()
  const english = {}
  for (const area of areas) {
    const catalog = await load(path.join(i18nRoot, 'en', `${area}.ts`))
    for (const [key, message] of Object.entries(catalog)) {
      if (!key.startsWith(`${area}.`)) problems.push(`en/${area}.ts: key ${key} does not start with "${area}."`)
      if (typeof message !== 'string' && typeof message?.other !== 'string') problems.push(`en/${area}.ts: ${key} needs a string or plural forms with "other"`)
      english[key] = { area, message }
    }
  }
  const englishIndex = await load(path.join(i18nRoot, 'en/index.ts'))
  for (const key of Object.keys(english)) if (!(key in englishIndex)) problems.push(`en/index.ts: area ${english[key].area} is not included (${key})`)

  for (const locale of TRANSLATIONS) {
    const translationIndex = await load(path.join(i18nRoot, locale, 'index.ts'))
    for (const area of areas) {
      const file = path.join(i18nRoot, locale, `${area}.ts`)
      let catalog
      try { catalog = await load(file) } catch { problems.push(`${locale}/${area}.ts: missing`); continue }
      const areaKeys = Object.keys(english).filter(key => english[key].area === area)
      for (const key of areaKeys) {
        if (!(key in catalog)) { problems.push(`${locale}/${area}.ts: missing ${key}`); continue }
        if (!(key in translationIndex)) problems.push(`${locale}/index.ts: area ${area} is not included (${key})`)
        const expected = placeholders(english[key].message).join(', ')
        const actual = placeholders(catalog[key]).join(', ')
        if (expected !== actual) problems.push(`${locale}/${area}.ts: ${key} uses {${actual}} instead of {${expected}}`)
      }
      for (const key of Object.keys(catalog)) if (!areaKeys.includes(key)) problems.push(`${locale}/${area}.ts: extra ${key}`)
    }
    const extraFiles = (await readdir(path.join(i18nRoot, locale))).filter(name => name.endsWith('.ts') && name !== 'index.ts' && !areas.includes(name.slice(0, -3)))
    for (const name of extraFiles) problems.push(`${locale}/${name}: no English area`)
  }

  const sources = await Promise.all((await sourceFiles(path.join(webuiRoot, 'src'))).map(file => readFile(file, 'utf8')))
  const used = sources.join('\n')
  for (const key of Object.keys(english)) if (!used.includes(`'${key}'`)) problems.push(`en/${english[key].area}.ts: ${key} is not used`)
  return problems
}

/**
 * zh-CN/commands.json translates the user copy of the ctl registry: every user command's
 * summary, its parameters' help and the summaries of nouns with user commands, as Main's
 * Channels/UserCommands.cs shows them in the `/` menu. Each entry records the English it
 * translates, so a changed English text is reported until the translation follows.
 */
async function checkCommandCopy() {
  const problems = []
  const repository = path.resolve(webuiRoot, '../..')
  const registry = JSON.parse(await readFile(path.join(repository, 'dotnet/Foxwarm/Tools/Ctl/CtlCommands.json'), 'utf8'))
  const commandsSource = await readFile(path.join(repository, 'dotnet/Foxwarm/Channels/UserCommands.cs'), 'utf8')
  const copy = JSON.parse(await readFile(path.join(i18nRoot, 'zh-CN/commands.json'), 'utf8'))
  const expected = new Map()
  const user = registry.commands.filter(command => command.ingress?.includes('user'))
  for (const noun of registry.nouns) {
    if (user.some(command => command.path.split(' ')[0] === noun.name)) expected.set(`nouns.${noun.name}`, noun.copy?.user ?? noun.summary)
  }
  for (const command of user) {
    const userCopy = command.copy?.user ?? {}
    expected.set(`commands.${command.path}.summary`, userCopy.summary ?? command.summary)
    for (const parameter of command.params ?? []) {
      if (parameter.ingress && !parameter.ingress.includes('user')) continue
      const help = userCopy.params?.[parameter.name] ?? parameter.help
      if (help != null) expected.set(`commands.${command.path}.params.${parameter.name}`, help)
    }
  }
  const actual = new Map()
  if (!commandsSource.includes(JSON.stringify(copy.help?.en))) problems.push('zh-CN/commands.json: help.en is not the /help description in UserCommands.cs')
  if (!copy.help?.zh) problems.push('zh-CN/commands.json: help needs zh')
  for (const [noun, entry] of Object.entries(copy.nouns ?? {})) actual.set(`nouns.${noun}`, entry)
  for (const [commandPath, command] of Object.entries(copy.commands ?? {})) {
    actual.set(`commands.${commandPath}.summary`, command.summary)
    for (const [name, entry] of Object.entries(command.params ?? {})) actual.set(`commands.${commandPath}.params.${name}`, entry)
  }
  for (const [key, english] of expected) {
    const entry = actual.get(key)
    if (!entry?.zh) problems.push(`zh-CN/commands.json: missing ${key}`)
    else if (entry.en !== english) problems.push(`zh-CN/commands.json: ${key} translates "${entry.en}", but the English is now "${english}"`)
  }
  for (const key of actual.keys()) if (!expected.has(key)) problems.push(`zh-CN/commands.json: extra ${key}`)
  return problems
}

const problems = [...await checkCatalogs(), ...await checkCommandCopy()]
if (problems.length) {
  console.error(`WebUI catalogs: ${problems.length} problem(s)`)
  for (const problem of problems) console.error(`  ${problem}`)
  process.exit(1)
}
console.log('WebUI catalogs: complete')
