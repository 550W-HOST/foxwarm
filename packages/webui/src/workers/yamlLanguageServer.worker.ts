/// <reference lib="webworker" />
// The YAML language server for the WebUI's configuration editors: yaml-language-server's language
// service behind an LSP connection on this worker's message port. The editors reach it through
// @codemirror/lsp-client (yamlLanguageSupport.ts). Schemas are the static frontend schemas; nothing
// is fetched, and formatting is not offered.
import {
  BrowserMessageReader,
  BrowserMessageWriter,
  createConnection,
  TextDocuments,
  TextDocumentSyncKind,
} from 'vscode-languageserver/browser'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { getLanguageService } from 'yaml-language-server/out/src/languageservice/yamlLanguageService.js'
import { YAML_CONFIG_SCHEMAS } from '../yamlConfigSchemas'

/** Milliseconds of quiet after an edit before the document is validated again. */
const VALIDATION_DELAY_MS = 200

const scope = self as unknown as DedicatedWorkerGlobalScope
const connection = createConnection(new BrowserMessageReader(scope), new BrowserMessageWriter(scope))
const documents = new TextDocuments(TextDocument)
const bundledSchemas = new Map(YAML_CONFIG_SCHEMAS.map((entry) => [entry.uri, JSON.stringify(entry.schema)]))
const pendingValidation = new Map<string, ReturnType<typeof setTimeout>>()

let languageService: ReturnType<typeof getLanguageService> | null = null

connection.onInitialize((params) => {
  languageService = getLanguageService({
    // Only the bundled schemas resolve; there are no remote schema requests.
    schemaRequestService: (uri: string) => {
      const content = bundledSchemas.get(uri)
      return content === undefined ? Promise.reject(new Error(`Schema ${uri} is not available`)) : Promise.resolve(content)
    },
    workspaceContext: {
      resolveRelativePath: (relativePath: string, resource: string) => String(new URL(relativePath, resource)),
    },
    telemetry: {
      send() {},
      sendError(name: string, error: unknown) {
        console.error('yaml-language-server', name, error)
      },
      sendTrack() {},
    },
    clientCapabilities: params.capabilities,
  } as Parameters<typeof getLanguageService>[0])
  languageService.configure({
    validate: true,
    hover: true,
    completion: true,
    format: false,
    hoverSchemaSource: false,
    isKubernetes: false,
    yamlVersion: '1.2',
    schemas: YAML_CONFIG_SCHEMAS,
  })
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      // A space or colon opens value suggestions after `key:`, as in monaco-yaml.
      completionProvider: { triggerCharacters: [' ', ':'] },
      hoverProvider: true,
    },
  }
})

const validate = async (document: TextDocument) => {
  if (!languageService) return
  const diagnostics = await languageService.doValidation(document, false)
  // A newer version is already queued for validation; its result replaces this one.
  if (documents.get(document.uri)?.version !== document.version) return
  connection.sendDiagnostics({ uri: document.uri, version: document.version, diagnostics })
}

const scheduleValidation = (document: TextDocument) => {
  clearTimeout(pendingValidation.get(document.uri))
  pendingValidation.set(document.uri, setTimeout(() => {
    pendingValidation.delete(document.uri)
    void validate(document).catch((error) => console.error('yaml-language-server validation', error))
  }, VALIDATION_DELAY_MS))
}

documents.onDidChangeContent(({ document }) => scheduleValidation(document))
documents.onDidClose(({ document }) => {
  clearTimeout(pendingValidation.get(document.uri))
  pendingValidation.delete(document.uri)
  connection.sendDiagnostics({ uri: document.uri, diagnostics: [] })
})

connection.onCompletion(async ({ textDocument, position }) => {
  const document = documents.get(textDocument.uri)
  return document && languageService ? languageService.doComplete(document, position, false) : null
})

connection.onHover(async ({ textDocument, position }) => {
  const document = documents.get(textDocument.uri)
  return document && languageService ? languageService.doHover(document, position) : null
})

documents.listen(connection)
connection.listen()
