import { t } from './i18n/core'

/** One-based position of a YAML syntax or model selection error. */
export type YamlErrorPosition = { line: number; column: number }

/** A failed YAML save and its position, when supplied. */
export class YamlSaveError extends Error {
  constructor(message: string, readonly position: YamlErrorPosition | null) {
    super(message)
  }
}

/** The error for a failed YAML save's response body. Other failures keep the server's message. */
export function yamlSaveError(data: unknown, fallback: string): YamlSaveError {
  const body = data && typeof data === 'object' ? data as { error?: unknown; code?: unknown; line?: unknown; column?: unknown; model?: unknown } : {}
  if (body.code === 'UNKNOWN_ADVISOR_MODEL') return new YamlSaveError(t('setup.error.advisorModel'), null)
  if (Number.isInteger(body.line) && Number.isInteger(body.column)) {
    const position = { line: body.line as number, column: body.column as number }
    if (body.code === 'YAML_SYNTAX') return new YamlSaveError(t('editor.yamlSyntax', position), position)
    if (body.code === 'UNKNOWN_DEFAULT_MODEL' && typeof body.model === 'string') {
      return new YamlSaveError(t('setup.error.defaultModel', { model: body.model, line: position.line }), position)
    }
  }
  return new YamlSaveError(typeof body.error === 'string' && body.error ? body.error : fallback, null)
}

/** The position a failed save points at, if the error came from `yamlSaveError`. */
export const yamlErrorPosition = (error: unknown) => error instanceof YamlSaveError ? error.position : null
