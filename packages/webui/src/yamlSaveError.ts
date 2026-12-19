import { t } from './i18n/core'

/** Where a saved YAML document failed to parse, from a save route's `YAML_SYNTAX` error. */
export type YamlErrorPosition = { line: number; column: number }

/**
 * A failed YAML save's message and, for a syntax error, its position (one-based). Other failures
 * keep the server's message.
 */
export function yamlSaveError(data: unknown, fallback: string): { message: string; position: YamlErrorPosition | null } {
  const body = data && typeof data === 'object' ? data as { error?: unknown; code?: unknown; line?: unknown; column?: unknown } : {}
  if (body.code === 'YAML_SYNTAX' && Number.isInteger(body.line) && Number.isInteger(body.column)) {
    const position = { line: body.line as number, column: body.column as number }
    return { message: t('editor.yamlSyntax', position), position }
  }
  return { message: typeof body.error === 'string' && body.error ? body.error : fallback, position: null }
}
