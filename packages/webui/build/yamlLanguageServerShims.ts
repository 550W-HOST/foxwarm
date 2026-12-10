import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'

const shim = (name: string) => fileURLToPath(new URL(`../src/workers/shims/${name}.ts`, import.meta.url))

/**
 * Module replacements for the YAML language server worker. yaml-language-server targets Node and
 * bundlers with Node polyfills: `path` becomes path-browserify, and Ajv meta-validation and Prettier
 * formatting, which the WebUI editors don't use, become small stubs (see src/workers/shims).
 */
const REPLACEMENTS: Record<string, string> = {
  ajv: shim('ajv'),
  'ajv/dist/2019.js': shim('ajv2019'),
  'ajv/dist/2020.js': shim('ajv2020'),
  'ajv-draft-04': shim('ajvDraft04'),
  'ajv-i18n': shim('ajvI18n'),
  'prettier/standalone': shim('prettier'),
  'prettier/plugins/yaml': shim('prettier'),
  'prettier/plugins/estree': shim('prettier'),
}

export function yamlLanguageServerShims(): Plugin {
  return {
    name: 'foxwarm-yaml-language-server-shims',
    enforce: 'pre',
    async resolveId(source, importer) {
      if (source === 'path') return this.resolve('path-browserify', importer, { skipSelf: true })
      return REPLACEMENTS[source]
    },
  }
}
