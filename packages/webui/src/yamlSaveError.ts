import { t } from './i18n/core'

/** Where a saved YAML document failed to parse, from a save route's `YAML_SYNTAX` error. */
export type YamlErrorPosition = { line: number; column: number }

/** A failed YAML save: its message and, for a syntax error, the one-based position. */
export class YamlSaveError extends Error {
  constructor(message: string, readonly position: YamlErrorPosition | null) {
    super(message)
  }
}

/** The error for a failed YAML save's response body. Other failures keep the server's message. */
export function yamlSaveError(data: unknown, fallback: string): YamlSaveError {
  const body = data && typeof data === 'object' ? data as { error?: unknown; code?: unknown; line?: unknown; column?: unknown } : {}
  if (body.code === 'YAML_SYNTAX' && Number.isInteger(body.line) && Number.isInteger(body.column)) {
    const position = { line: body.line as number, column: body.column as number }
    return new YamlSaveError(t('editor.yamlSyntax', position), position)
  }
  return new YamlSaveError(typeof body.error === 'string' && body.error ? body.error : fallback, null)
}

/** The position a failed save points at, if the error came from `yamlSaveError`. */
export const yamlErrorPosition = (error: unknown) => error instanceof YamlSaveError ? error.position : null
