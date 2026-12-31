import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { loadCodeEditorRuntime, loadYamlEditorSupport } from '../codeEditor/loader'
import type { CodeEditorHandle } from '../codeEditor/runtime'
import { useI18n } from '../i18n/react'
import { FoxSpinner } from './FoxLoaders'

interface SimpleCodeEditorProps {
  value: string
  onChange: (value: string) => void
  language?: string
  height?: number | string
  placeholder?: string
  readOnly?: boolean
  /** The document's identity: its own editor state and undo history; a YAML file name selects its schema. */
  modelUri?: string
  focusRequest?: number
  /** Moves the cursor to this one-based position each time a new request object arrives. */
  revealRequest?: { line: number; column: number } | null
  ariaLabel?: string
  initialFoldLevel?: number
  /** Picks the language from this file name when `language` is not given. */
  fileName?: string
  wordWrap?: boolean
  /** Receives the editor once it is ready. */
  onReady?: (editor: CodeEditorHandle | null) => void
}

export default function SimpleCodeEditor({
  value,
  onChange,
  language,
  fileName,
  wordWrap = true,
  height = 280,
  placeholder,
  readOnly = false,
  modelUri,
  focusRequest = 0,
  revealRequest = null,
  ariaLabel,
  initialFoldLevel,
  onReady,
}: SimpleCodeEditorProps) {
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<CodeEditorHandle | null>(null)
  const onChangeRef = useRef(onChange)
  const valueRef = useRef(value)
  const readOnlyRef = useRef(readOnly)
  const wordWrapRef = useRef(wordWrap)
  const focusRequestRef = useRef(focusRequest)
  const fallbackRef = useRef<HTMLTextAreaElement | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)

  onChangeRef.current = onChange
  valueRef.current = value
  readOnlyRef.current = readOnly
  wordWrapRef.current = wordWrap
  focusRequestRef.current = focusRequest

  useEffect(() => {
    let disposed = false
    let destroyYamlSupport: (() => void) | null = null
    // The configuration editors get the YAML language server; the schema follows the model URI.
    const yamlAssistance = language === 'yaml' && !!modelUri

    const start = async () => {
      let runtime
      let yamlSupport
      try {
        [runtime, yamlSupport] = await Promise.all([
          loadCodeEditorRuntime(),
          yamlAssistance ? loadYamlEditorSupport() : null,
        ])
      } catch (error) {
        if (!disposed) setLoadError(error instanceof Error ? error.message : String(error))
        return
      }
      // A language that fails to load leaves the text unhighlighted.
      const languageSupport = yamlSupport
        ? null
        : await runtime.loadEditorLanguage(language === 'plaintext' ? undefined : language, language ? undefined : fileName).catch(() => null)
      if (disposed || !containerRef.current) return
      const assistance = yamlSupport && modelUri ? yamlSupport.yamlEditorSupport(modelUri, valueRef.current) : null
      destroyYamlSupport = assistance?.destroy ?? null
      const editor = runtime.createCodeEditor({
        parent: containerRef.current,
        value: valueRef.current,
        readOnly: readOnlyRef.current,
        wordWrap: wordWrapRef.current,
        ariaLabel: ariaLabel ?? t('editor.label'),
        placeholder,
        language: languageSupport,
        extensions: assistance?.extension,
        onChange: (next) => onChangeRef.current(next),
        onDiagnosticCount: (count) => {
          if (wrapperRef.current) wrapperRef.current.dataset.markerCount = String(count)
        },
      })
      editorRef.current = editor
      if (initialFoldLevel !== undefined) editor.foldToLevel(initialFoldLevel)
      if (focusRequestRef.current > 0) editor.focus()
      setReady(true)
      onReady?.(editor)
    }

    void start()

    return () => {
      disposed = true
      if (editorRef.current) onReady?.(null)
      editorRef.current?.destroy()
      editorRef.current = null
      destroyYamlSupport?.()
    }
    // The editor is created once per mount; later prop changes are applied by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    editorRef.current?.setReadOnly(readOnly)
  }, [readOnly])

  useEffect(() => {
    editorRef.current?.setWordWrap(wordWrap)
  }, [wordWrap])

  const languageRef = useRef(language)
  useEffect(() => {
    const editor = editorRef.current
    if (!editor || language === languageRef.current) return
    languageRef.current = language
    let current = true
    void loadCodeEditorRuntime()
      .then((runtime) => runtime.loadEditorLanguage(language === 'plaintext' ? undefined : language, language ? undefined : fileName))
      .then((support) => { if (current) editor.setLanguage(support) })
      .catch(() => {})
    return () => { current = false }
  }, [language, fileName])

  useLayoutEffect(() => {
    editorRef.current?.setValue(value)
  }, [value])

  useEffect(() => {
    if (focusRequest > 0) {
      if (editorRef.current) editorRef.current.focus()
      else fallbackRef.current?.focus()
    }
  }, [focusRequest, loadError])

  useEffect(() => {
    if (!revealRequest) return
    const { line, column } = revealRequest
    if (editorRef.current) { editorRef.current.revealPosition(line, column); return }
    const fallback = fallbackRef.current
    if (!fallback) return
    const lines = fallback.value.split('\n')
    const row = Math.min(Math.max(1, line), lines.length)
    const at = lines.slice(0, row - 1).reduce((sum, text) => sum + text.length + 1, 0) + Math.min(Math.max(0, column - 1), lines[row - 1].length)
    fallback.focus()
    fallback.setSelectionRange(at, at)
  }, [revealRequest, ready, loadError])

  if (loadError) {
    return (
      <div
        ref={wrapperRef}
        className="flex overflow-hidden border border-fw-warning-border bg-fw-surface dark:border-fw-warning-border dark:bg-fw-canvas-edge"
        style={{ height: typeof height === 'number' ? `${height}px` : height }}
        data-editor-model-uri={modelUri}
        data-editor-ready="true"
        data-editor-fallback="true"
        data-marker-count="0"
      >
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="border-b border-fw-warning-border bg-fw-warning-surface px-3 py-1.5 text-xs text-fw-warning dark:border-fw-warning-border dark:bg-fw-warning-surface-strong/40 dark:text-fw-warning">
            {readOnly ? t('editor.fallbackReadOnly') : t('editor.fallback')}
          </div>
          <textarea
            ref={fallbackRef}
            data-bare-field
            value={value}
            onChange={(event) => onChangeRef.current(event.target.value)}
            readOnly={readOnly}
            placeholder={placeholder}
            aria-label={ariaLabel ?? t('editor.label')}
            wrap={wordWrap ? 'soft' : 'off'}
            className="min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-[13px] leading-5 text-fw-text-strong outline-none dark:text-fw-text-strong"
            spellCheck={false}
          />
        </div>
      </div>
    )
  }

  return (
    <div
      ref={wrapperRef}
      className="relative overflow-hidden border border-fw-border-strong bg-fw-surface dark:border-fw-border dark:bg-fw-canvas-edge"
      style={{ height: typeof height === 'number' ? `${height}px` : height }}
      data-editor-model-uri={modelUri}
      data-editor-ready={ready ? 'true' : 'false'}
      data-marker-count="0"
      aria-label={ariaLabel ?? t('editor.label')}
      aria-busy={ready ? undefined : true}
    >
      {/* Out of flow, so the document never sizes the box: the owner's height applies even under an
          intrinsic (min-content) height, and the CodeMirror scroller scrolls inside it. */}
      <div ref={containerRef} className="absolute inset-0" />
      {ready ? null : (
        <div className="absolute inset-0 flex items-center justify-center text-fw-text-muted" data-editor-loading>
          <FoxSpinner size={28} />
        </div>
      )}
    </div>
  )
}
