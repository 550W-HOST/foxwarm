type Validator = ((data: unknown) => boolean) & { errors: null }

const alwaysValid: Validator = Object.assign(() => true, { errors: null })

/**
 * The part of Ajv's API yaml-language-server uses for meta-validation, accepting every schema. Ajv is
 * CommonJS and the language service reads its class from `default`, so the module default is
 * `{ default: Class }`.
 */
export function createAjvStub(defaultMeta: string) {
  class AjvStub {
    defaultMeta(): string {
      return defaultMeta
    }

    getSchema(): Validator {
      return alwaysValid
    }

    compile(): Validator {
      return alwaysValid
    }
  }
  return { default: AjvStub }
}
