import type { Plugin } from 'vite'
import { userCommandHeads } from '../src/userCommandHeads.ts'

/**
 * The WebUI reads the ctl registry to display which tool a command runs and to classify user
 * `/` commands. Bundle the model's command paths, parameters and targets, without help text,
 * and the user command heads.
 */
export function ctlRegistryPlugin(): Plugin {
  return {
    name: 'foxwarm-ctl-registry',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('/Tools/Ctl/CtlCommands.json')) return null
      return { code: JSON.stringify(slimCtlRegistry(JSON.parse(code))), map: null }
    },
  }
}

const forModel = (item: { ingress?: string[] }) => !item.ingress || item.ingress.includes('model')

interface RegistryCommand {
  path: string
  ingress?: string[]
  aliases?: unknown[]
  target: unknown
  params?: Array<{ ingress?: string[], help?: unknown, [key: string]: unknown }>
}

export function slimCtlRegistry(registry: { commands: RegistryCommand[], nouns?: Array<{ name: string }>, shortcuts?: Array<{ name: string }> }) {
  return {
    userHeads: userCommandHeads(registry),
    // Only the model's commands, parameters and aliases: the timeline shows model calls.
    commands: registry.commands.filter(forModel).map(command => {
      const aliases = (command.aliases || []).filter(alias => typeof alias === 'string')
      return {
        path: command.path,
        ...(aliases.length ? { aliases } : {}),
        target: command.target,
        params: (command.params || []).filter(forModel).map(parameter => {
          const { help: _help, ingress: _ingress, ...shape } = parameter
          return shape
        }),
      }
    }),
  }
}
