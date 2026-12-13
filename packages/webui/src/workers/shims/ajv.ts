// yaml-language-server checks every schema against its draft's meta-schema with Ajv. Our schemas are
// static and validated by the WebUI tests, so the YAML worker skips that check, as monaco-yaml did, and
// keeps Ajv and its meta-schemas out of the bundle. `defaultMeta` still names the real draft, because
// the language service uses it to recognise a schema's `$schema` dialect.
import { createAjvStub } from './ajvStub'

export default createAjvStub('http://json-schema.org/draft-07/schema')
