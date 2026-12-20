// User `/` command descriptions come from Main in English (the ctl registry's user copy). Each
// carries a stable `copyKey` (`help`, `noun:<noun>`, `command:<path>`, `param:<path>:<name>`); in
// Chinese the slash menu shows the translation from zh-CN/commands.json and the server text for
// anything without one. scripts/check-i18n.mjs keeps that file in step with the registry.
import type { SlashCommandAutocompleteNode, SlashCommandOption } from '../components/chatShared'
import type { Locale } from './locale'

type Entry = { en: string, zh: string }
interface CommandCopyFile {
  help: Entry
  nouns: Record<string, Entry>
  commands: Record<string, { summary: Entry, params?: Record<string, Entry> }>
}

export type CommandCopy = ReadonlyMap<string, string>

let chinese: Promise<CommandCopy> | null = null

/** The translations for a locale, or null for English. */
export function loadCommandCopy(locale: Locale): Promise<CommandCopy> | null {
  if (locale !== 'zh-CN') return null
  chinese ??= import('./zh-CN/commands.json').then(({ default: file }) => {
    const copy = new Map<string, string>()
    const data = file as CommandCopyFile
    copy.set('help', data.help.zh)
    for (const [noun, entry] of Object.entries(data.nouns)) copy.set(`noun:${noun}`, entry.zh)
    for (const [path, command] of Object.entries(data.commands)) {
      copy.set(`command:${path}`, command.summary.zh)
      for (const [name, entry] of Object.entries(command.params ?? {})) copy.set(`param:${path}:${name}`, entry.zh)
    }
    return copy
  })
  return chinese
}

const localizeNode = (node: SlashCommandAutocompleteNode, copy: CommandCopy): SlashCommandAutocompleteNode => ({
  ...node,
  description: (node.copyKey && copy.get(node.copyKey)) || node.description,
  children: node.children?.map(child => localizeNode(child, copy)),
})

export function localizeCommands(commands: SlashCommandOption[], copy: CommandCopy | null): SlashCommandOption[] {
  if (!copy) return commands
  return commands.map(command => ({
    ...command,
    description: (command.copyKey && copy.get(command.copyKey)) || command.description,
    autocomplete: command.autocomplete
      ? { ...command.autocomplete, children: command.autocomplete.children?.map(child => localizeNode(child, copy)) }
      : command.autocomplete,
  }))
}
