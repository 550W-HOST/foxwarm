#!/usr/bin/env node
// Makes the whole hero recording again: records and encodes both languages, then builds and checks the site.
//
//   node website/recording/run.mjs [--lang zh|en] [--out <takes directory>]
//
// README.md lists what it needs. Each language starts from an empty takes directory.
import { spawnSync } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values: options } = parseArgs({ options: { lang: { type: 'string' }, out: { type: 'string', default: join(tmpdir(), 'hero-takes') } } })
if (!process.env.HERO_MODEL_URL) throw new Error('Set HERO_MODEL_URL to an OpenAI Responses-compatible API.')
const website = resolve(import.meta.dirname, '..')
const run = (command, args, cwd) => {
  const { status, error } = spawnSync(command, args, { cwd, stdio: 'inherit' })
  if (error) throw error
  if (status) process.exit(status)
}
const languages = options.lang ? [options.lang] : ['zh', 'en']
for (const lang of languages) {
  const takes = join(resolve(options.out), lang)
  await rm(takes, { recursive: true, force: true })
  run(process.execPath, [join(import.meta.dirname, 'record.mjs'), '--lang', lang, '--out', takes])
}
// Encoding competes with the run for the processor, so it waits until both are recorded.
for (const lang of languages) run(process.execPath, [join(import.meta.dirname, 'encode.mjs'), '--take', join(resolve(options.out), lang, 'take-1')])
run('npm', ['run', 'check'], website)
