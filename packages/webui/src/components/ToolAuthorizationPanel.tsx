import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import YAML from 'yaml'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import { TOOL_AUTHORIZATION_YAML_MODEL_URI } from '../yamlDocumentUris'
import { yamlErrorPosition, yamlSaveError, type YamlErrorPosition } from '../yamlSaveError'
import SimpleCodeEditor from './SimpleCodeEditor'
import SetupLoadState from './SetupLoadState'
import SaveBar from './SaveBar'
import { RuleList, pill } from './SystemAgentLayers'

type PolicyState = {
  exists: boolean
  yaml: string
  revision: string
  error?: string
  warnings?: string[]
  scripted: boolean
  defaultAction: string
  expandedRules: unknown[]
}

type PreviewState = {
  draft: boolean
  rules: unknown[]
  defaultAction: string
  error?: string
}

type SaveResult = { kind: 'success' | 'error'; message: string; conflict?: boolean }

interface ToolAuthorizationPanelProps {
  active: boolean
  /** Incremented by the Setup Refresh action. */
  refreshRequest: number
}

function warningsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function looksScriptedYaml(text: string): boolean {
  try {
    const parsed = YAML.parse(text)
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.hasOwn(parsed, 'script')
  } catch {
    return /^\s*script\s*:/m.test(text)
  }
}

/**
 * What the editor starts from while no policy file exists: the same policy as the absent file, with
 * a commented example. Saving it unchanged isn't offered, so the file is created only by an edit.
 */
export const TOOL_AUTHORIZATION_TEMPLATE = `# Tool authorization for every agent and connected client.
# Rules are checked in order and the first match decides; an agent's own rules can only narrow this.
# defaultAction applies to agents; a connected client can use only what an allow rule grants.
# Example: ask before an agent runs a command on a Node.
#   - id: ask-exec
#     tool: {source: node, name: exec}
#     action: ask
version: 1
defaultAction: allow
rules: []
`

// Setup > Authorization: the complete global tool authorization policy in the schema-aware YAML
// editor. Every save carries the revision the text was loaded from; the server refuses it when the
// active policy changed meanwhile, and the panel then offers to reload.
export default function ToolAuthorizationPanel({ active, refreshRequest }: ToolAuthorizationPanelProps) {
  const { t } = useI18n()
  const [policy, setPolicy] = useState<PolicyState | null>(null)
  const [text, setText] = useState('')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveResult, setSaveResult] = useState<SaveResult | null>(null)
  // A save that failed on YAML syntax moves the editor's cursor to the error.
  const [errorAt, setErrorAt] = useState<YamlErrorPosition | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const textRef = useRef(text)
  const editRevisionRef = useRef(0)
  const baseRevisionRef = useRef<string | null>(null)
  // The text of the policy at baseRevisionRef: the editor is unedited while it still shows it.
  const loadedTextRef = useRef<string | null>(null)
  const loadGenerationRef = useRef(0)
  const saveGenerationRef = useRef(0)
  const previewGenerationRef = useRef(0)
  const savingRef = useRef(false)
  textRef.current = text

  const hasScript = useMemo(() => Boolean(policy?.scripted) || looksScriptedYaml(text), [policy?.scripted, text])

  const updateText = (next: string) => {
    if (textRef.current === next) return
    textRef.current = next
    editRevisionRef.current += 1
    setText(next)
    setSaveResult((current) => (current?.conflict ? current : null))
  }

  const hydrate = (next: PolicyState) => {
    const shown = next.exists ? next.yaml : TOOL_AUTHORIZATION_TEMPLATE
    baseRevisionRef.current = next.revision
    loadedTextRef.current = shown
    setPolicy(next)
    textRef.current = shown
    editRevisionRef.current += 1
    setText(shown)
    setPreview(
      next.scripted && !next.error
        ? { draft: false, rules: next.expandedRules, defaultAction: next.defaultAction }
        : null,
    )
  }

  // `replaceEdits` discards unsaved text (Reload after a refusal); otherwise only an unedited
  // editor takes the loaded policy, and edited text keeps the revision it was based on.
  const load = async (replaceEdits: boolean) => {
    const generation = ++loadGenerationRef.current
    setLoadError(null)
    try {
      const response = await fetch(`${API_BASE_PATH}/setup/authorization`)
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || t('toolAuthorization.error.load', { status: response.status }))
      // A save in flight publishes the revision it installs; a refresh doesn't race it.
      if (generation !== loadGenerationRef.current || savingRef.current) return
      const next: PolicyState = {
        exists: data.exists === true,
        yaml: typeof data.yaml === 'string' ? data.yaml : '',
        revision: String(data.revision ?? ''),
        error: typeof data.error === 'string' ? data.error : undefined,
        warnings: warningsOf(data.warnings),
        scripted: data.scripted === true,
        defaultAction: typeof data.defaultAction === 'string' ? data.defaultAction : 'allow',
        expandedRules: Array.isArray(data.expandedRules) ? data.expandedRules : [],
      }
      if (replaceEdits || baseRevisionRef.current === null || textRef.current === loadedTextRef.current) {
        saveGenerationRef.current += 1
        setSaveResult(null)
        hydrate(next)
      } else if (baseRevisionRef.current === next.revision) {
        setPolicy(next)
      }
    } catch (error) {
      if (generation === loadGenerationRef.current) setLoadError(error instanceof Error ? error.message : String(error))
    }
  }

  useEffect(() => {
    void load(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshRequest])

  const runPreview = async () => {
    const generation = ++previewGenerationRef.current
    const submitted = textRef.current
    setPreviewing(true)
    try {
      const response = await fetch(`${API_BASE_PATH}/setup/authorization/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ yaml: submitted }),
      })
      const data = await response.json().catch(() => ({}))
      if (generation !== previewGenerationRef.current) return
      if (!response.ok) {
        setPreview({ draft: submitted !== loadedTextRef.current, rules: [], defaultAction: 'allow', error: data.error || t('toolAuthorization.error.preview') })
      } else {
        setPreview({
          draft: submitted !== loadedTextRef.current,
          rules: Array.isArray(data.expandedRules) ? data.expandedRules : [],
          defaultAction: typeof data.defaultAction === 'string' ? data.defaultAction : 'allow',
        })
      }
      setPreviewOpen(true)
    } catch (error) {
      if (generation === previewGenerationRef.current) {
        setPreview({ draft: submitted !== loadedTextRef.current, rules: [], defaultAction: 'allow', error: error instanceof Error ? error.message : String(error) })
        setPreviewOpen(true)
      }
    } finally {
      if (generation === previewGenerationRef.current) setPreviewing(false)
    }
  }

  const save = async () => {
    // Unedited text is never saved: the button is off then, and Ctrl/Meta+S follows it, so an
    // absent policy file is created only by an edit.
    if (savingRef.current || baseRevisionRef.current === null || textRef.current === loadedTextRef.current) return
    savingRef.current = true
    const generation = ++saveGenerationRef.current
    const submittedEdit = editRevisionRef.current
    const submitted = textRef.current
    setSaving(true)
    setSaveResult(null)
    try {
      const response = await fetch(`${API_BASE_PATH}/setup/authorization`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ yaml: submitted, revision: baseRevisionRef.current }),
      })
      const data = await response.json().catch(() => ({}))
      if (generation !== saveGenerationRef.current) return
      if (response.status === 409) {
        setSaveResult({ kind: 'error', conflict: true, message: t('toolAuthorization.conflict') })
        return
      }
      if (!response.ok) throw yamlSaveError(data, t('toolAuthorization.error.save', { status: response.status }))
      baseRevisionRef.current = String(data.revision ?? '')
      loadedTextRef.current = submitted
      const warnings = warningsOf(data.warnings)
      const scripted = data.scripted === true
      const defaultAction = typeof data.defaultAction === 'string' ? data.defaultAction : 'allow'
      const expandedRules = Array.isArray(data.expandedRules) ? data.expandedRules : []
      setPolicy({ exists: true, yaml: submitted, revision: baseRevisionRef.current, warnings, scripted, defaultAction, expandedRules })
      setPreview(scripted ? { draft: false, rules: expandedRules, defaultAction } : null)
      if (editRevisionRef.current === submittedEdit && textRef.current === submitted) {
        setSaveResult({
          kind: 'success',
          message: warnings.length > 0 ? t('toolAuthorization.savedWithWarnings', { warnings: warnings.join(' ') }) : t('toolAuthorization.saved'),
        })
      }
    } catch (error) {
      if (generation === saveGenerationRef.current && editRevisionRef.current === submittedEdit && textRef.current === submitted) {
        setSaveResult({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
        // Only while the editor still holds the text that failed: its position means nothing in other text.
        const position = yamlErrorPosition(error)
        if (position) setErrorAt(position)
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  // Cancel returns to the policy as loaded, with its own preview. After a refusal that text is out
  // of date, so Cancel loads the current policy instead, as Reload does.
  const cancel = () => {
    previewGenerationRef.current += 1
    setPreviewing(false)
    if (saveResult?.conflict) { void load(true); return }
    updateText(loadedTextRef.current ?? '')
    setSaveResult(null)
    setPreview(policy?.scripted && !policy.error ? { draft: false, rules: policy.expandedRules, defaultAction: policy.defaultAction } : null)
  }

  const handleSaveShortcut = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!active
      || event.key.toLowerCase() !== 's'
      || (!event.ctrlKey && !event.metaKey)
      || event.altKey
      || event.shiftKey) return
    event.preventDefault()
    if (event.repeat || event.nativeEvent.isComposing) return
    void save()
  }

  const isError = saveResult?.kind === 'error'
  const showPreviewPanel = preview !== null
  const previewBadge = preview?.error
    ? pill(t('toolAuthorization.invalidBadge'), 'danger')
    : preview?.rules.length
      ? pill(t('toolAuthorization.ruleCount', { count: preview.rules.length }), 'neutral')
      : pill(t('toolAuthorization.noRules'), 'muted')

  return (
    <div className="foxwarm-setup-editor-section">
      <div className="shrink-0">
        <p className="text-sm text-fw-text">{t('toolAuthorization.description')}</p>
        {policy && !policy.exists && (
          <p data-authorization-absent className="mt-2 text-sm text-fw-text-muted">{t('toolAuthorization.absent')}</p>
        )}
        {policy?.error && (
          <p role="alert" data-authorization-invalid className="mt-2 text-sm text-fw-danger">{t('toolAuthorization.invalid', { error: policy.error })}</p>
        )}
        {policy && loadError && <p role="alert" className="mt-2 text-sm text-fw-danger">{loadError}</p>}
      </div>

      {/* Nothing editable until the policy has loaded once: an empty editor would read as "no policy". */}
      {!policy ? <div className="mt-4 flex flex-1 flex-col"><SetupLoadState error={loadError} onRetry={() => void load(false)} /></div> : <>
      <div className="mt-4 min-h-72 flex-1" onKeyDownCapture={handleSaveShortcut}>
        <SimpleCodeEditor value={text} onChange={updateText} revealRequest={errorAt} language="yaml" height="100%" modelUri={TOOL_AUTHORIZATION_YAML_MODEL_URI} ariaLabel={t('toolAuthorization.editor')} />
      </div>
      <SaveBar className="mt-4 shrink-0" dirty={text !== loadedTextRef.current} saving={saving} saveLabel={t('toolAuthorization.save')} onSave={() => void save()}
        onCancel={cancel}
        status={<div className="flex min-w-0 flex-wrap items-center gap-2">
        {hasScript && (
          <button type="button" data-authorization-preview disabled={previewing || !policy} onClick={() => void runPreview()} className="fw-button fw-button-compact">
            {previewing ? t('toolAuthorization.previewing') : t('toolAuthorization.preview')}
          </button>
        )}
        {!saveResult && text !== loadedTextRef.current && <span data-save-bar-unsaved className="inline-flex items-center gap-1.5 text-fw-text-muted"><span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-fw-warning" />{t('common.unsavedChanges')}</span>}
        {saveResult && (
          <div
            role={isError ? 'alert' : 'status'}
            aria-live={isError ? 'assertive' : 'polite'}
            data-save-feedback="authorization"
            className={`min-w-0 whitespace-pre-wrap break-words ${isError ? 'text-fw-danger' : 'text-fw-success'}`}
          >
            {saveResult.message}
          </div>
        )}
        {saveResult?.conflict && (
          <button type="button" data-authorization-reload onClick={() => void load(true)} className="fw-button fw-button-compact">{t('toolAuthorization.reload')}</button>
        )}
      </div>} />

      {showPreviewPanel && (
        <div className="mt-4 shrink-0 rounded-lg border border-fw-border bg-fw-surface-sunken/60 px-3 py-2" data-authorization-expanded-preview>
          <button type="button" onClick={() => setPreviewOpen((open) => !open)} aria-expanded={previewOpen} className="flex w-full items-center gap-1.5 text-left text-xs font-medium text-fw-text-strong">
            {previewOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fw-text-muted" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fw-text-muted" />}
            <span>{t('toolAuthorization.expanded')}</span>
            {previewBadge}
            {preview.draft ? pill(t('toolAuthorization.draft'), 'neutral') : null}
          </button>
          {previewOpen && (
            <div className="mt-2 max-h-64 overflow-y-auto">
              {preview.error ? (
                <div role="alert" className="rounded-lg bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">{preview.error}</div>
              ) : (
                <>
                  <RuleList rules={preview.rules} emptyText={t('toolAuthorization.noRulesGenerated')} />
                  {preview.defaultAction !== 'allow' ? <div className="mt-1.5 text-xs text-fw-text-muted">{t('toolAuthorization.defaultAction', { action: preview.defaultAction })}</div> : null}
                </>
              )}
            </div>
          )}
        </div>
      )}
      </>}
    </div>
  )
}
