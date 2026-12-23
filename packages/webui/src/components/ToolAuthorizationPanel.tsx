import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import YAML from 'yaml'
import { API_BASE_PATH } from '../config'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'
import { TOOL_AUTHORIZATION_YAML_MODEL_URI } from '../yamlDocumentUris'
import { yamlErrorPosition, yamlSaveError, YamlSaveError, type YamlErrorPosition } from '../yamlSaveError'
import SimpleCodeEditor from './SimpleCodeEditor'
import SetupLoadState from './SetupLoadState'
import SaveBar from './SaveBar'
import ManagementAgentsDialog from './ManagementAgentsDialog'
import { RuleList, pill } from './SystemAgentLayers'

type PolicyState = {
  exists: boolean
  yaml: string
  revision: string
  error?: string
  position?: YamlErrorPosition | null
  warnings?: string[]
  scripted: boolean
  defaultAction: string
  expandedRules: unknown[]
  selfOnlyRules?: number[]
}

type PreviewState = {
  draft: boolean
  rules: unknown[]
  selfOnlyRules?: number[]
  defaultAction: string
  error?: string
}

type SaveResult = { kind: 'success' | 'error'; message: string; conflict?: boolean }

interface ToolAuthorizationPanelProps {
  active: boolean
  /** Incremented by the Setup Refresh action. */
  refreshRequest: number
  nodeId?: string
}

function warningsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function savedPreview(policy: PolicyState | null): PreviewState | null {
  if (!policy || policy.error || !(policy.scripted || policy.selfOnlyRules?.length)) return null
  return { draft: false, rules: policy.expandedRules, defaultAction: policy.defaultAction, selfOnlyRules: policy.selfOnlyRules }
}

function looksScriptedYaml(text: string): boolean {
  try {
    const parsed = YAML.parse(text)
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.hasOwn(parsed, 'script')
  } catch {
    return /^\s*script\s*:/m.test(text)
  }
}

function policyError(data: Record<string, unknown>, fallback: string) {
  const error = yamlSaveError(data, fallback)
  if (data.code !== 'POLICY_VALIDATION' || !Number.isInteger(data.line) || !Number.isInteger(data.column)) return error
  const position = { line: data.line as number, column: data.column as number }
  if (typeof data.fieldPath !== 'string' || !Array.isArray(data.allowedFields)) return new YamlSaveError(error.message, position)
  const message = t('toolAuthorization.error.field', { ...position, path: data.fieldPath, fields: data.allowedFields.join(', ') })
  return new YamlSaveError(typeof data.ruleId === 'string' ? t('toolAuthorization.error.rule', { id: data.ruleId, message }) : message, position)
}

// The commented examples preserve the absent policy. The Node restriction comes first so
// enabling all three together never lets an approval override read-only access.
function policyTemplate(selector: string) {
  return `version: 1
defaultAction: allow

## ${t('toolAuthorization.examples.start')}
## ${t('toolAuthorization.examples.order')}
#rules:
## ${t('toolAuthorization.examples.readOnly')}
#  - id: read-only-node
#    ${selector}
#    op: [env.write, env.exec, env.browser, env.tool]
#    action: deny

## ${t('toolAuthorization.examples.exec')}
#  - id: ask-exec
#    op: env.exec
#    action: ask

## ${t('toolAuthorization.examples.write')}
#  - id: ask-write
#    op: env.write
#    node: master
#    path: {within: "\${agent.dir}/protected"}
#    action: ask
`
}

// An ordinary policy: only the chosen Agents may write configuration. The deny has no caller, so it
// covers Agents created later; everything else keeps the default.
function managementPolicy(agents: string[]) {
  return `version: 1
defaultAction: allow

# ${t('toolAuthorization.management.yaml.order')}
rules:
  # ${t('toolAuthorization.management.yaml.allow')}
  - id: management-agents-config
    agent: [${agents.map(agent => JSON.stringify(agent)).join(', ')}]
    op: config.write
    action: allow

  # ${t('toolAuthorization.management.yaml.deny')}
  - id: deny-config-write
    op: config.write
    action: deny
    reason: ${JSON.stringify(t('toolAuthorization.management.yaml.reason'))}
`
}

// Setup > Authorization: the complete global tool authorization policy in the schema-aware YAML
// editor. Every save carries the revision the text was loaded from; the server refuses it when the
// active policy changed meanwhile, and the panel then offers to reload.
export default function ToolAuthorizationPanel({ active, refreshRequest, nodeId }: ToolAuthorizationPanelProps) {
  const { t, rich } = useI18n()
  const selector = `node: {exact: ${JSON.stringify(nodeId ?? 'build-box')}}`
  const template = policyTemplate(selector)
  const [policy, setPolicy] = useState<PolicyState | null>(null)
  const [text, setText] = useState('')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveResult, setSaveResult] = useState<SaveResult | null>(null)
  // Reveal a syntax or policy validation failure only in the document it describes.
  const [errorAt, setErrorAt] = useState<YamlErrorPosition | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [choosing, setChoosing] = useState(false)
  // The draft the management template wrote; until it is edited, choosing again replaces it.
  const [generated, setGenerated] = useState<{ text: string; agents: string[] } | null>(null)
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
    const shown = next.exists ? next.yaml : template
    setErrorAt(next.position ?? null)
    baseRevisionRef.current = next.revision
    loadedTextRef.current = shown
    setPolicy(next)
    textRef.current = shown
    editRevisionRef.current += 1
    setText(shown)
    setPreview(savedPreview(next))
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
      const problem = typeof data.error === 'string' ? policyError(data, data.error) : null
      const next: PolicyState = {
        exists: data.exists === true,
        yaml: typeof data.yaml === 'string' ? data.yaml : '',
        revision: String(data.revision ?? ''),
        error: problem?.message,
        position: problem?.position,
        warnings: warningsOf(data.warnings),
        selfOnlyRules: data.selfOnlyRules,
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

  // A retained editor may change language or be reopened from a different Node. Only an
  // untouched starter belongs to the UI; an edited or stored document belongs to the user.
  useEffect(() => {
    if (policy && !policy.exists && textRef.current === loadedTextRef.current && textRef.current !== template) {
      loadedTextRef.current = textRef.current = template
      setText(template)
    }
  }, [policy, template])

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
        const error = policyError(data, t('toolAuthorization.error.preview'))
        if (textRef.current === submitted && error.position) setErrorAt(error.position)
        setPreview({ draft: submitted !== loadedTextRef.current, rules: [], defaultAction: 'allow', error: error.message })
      } else {
        setPreview({
          draft: submitted !== loadedTextRef.current,
          rules: Array.isArray(data.expandedRules) ? data.expandedRules : [],
          selfOnlyRules: data.selfOnlyRules,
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
      if (!response.ok) throw policyError(data, t('toolAuthorization.error.save', { status: response.status }))
      baseRevisionRef.current = String(data.revision ?? '')
      loadedTextRef.current = submitted
      const warnings = warningsOf(data.warnings)
      const scripted = data.scripted === true
      const defaultAction = typeof data.defaultAction === 'string' ? data.defaultAction : 'allow'
      const expandedRules = Array.isArray(data.expandedRules) ? data.expandedRules : []
      const saved = { exists: true, yaml: submitted, revision: baseRevisionRef.current, warnings, scripted, defaultAction, expandedRules, selfOnlyRules: data.selfOnlyRules }
      setPolicy(saved)
      setPreview(savedPreview(saved))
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
    if (!policy?.exists) loadedTextRef.current = template
    updateText(loadedTextRef.current ?? '')
    setSaveResult(null)
    setPreview(savedPreview(policy))
  }

  const generatedDraft = generated !== null && text === generated.text
  const canUseTemplate = !saving && (text === loadedTextRef.current || generatedDraft)
  const useManagementTemplate = (agents: string[]) => {
    const next = managementPolicy(agents)
    setGenerated({ text: next, agents })
    updateText(next)
    setChoosing(false)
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
  const showPreviewPanel = preview !== null && (hasScript || text === loadedTextRef.current)
  const previewBadge = preview?.error
    ? pill(t('toolAuthorization.invalidBadge'), 'danger')
    : preview?.rules.length
      ? pill(t('toolAuthorization.ruleCount', { count: preview.rules.length }), 'neutral')
      : pill(t('toolAuthorization.noRules'), 'muted')

  return (
    <div className="foxwarm-setup-editor-section">
      <div className="shrink-0">
        <p className="text-fw-ui text-fw-text">{t('toolAuthorization.description')}</p>
        {nodeId && policy && (policy.exists || text !== loadedTextRef.current) && (
          <p className="mt-2 break-words text-fw-control text-fw-text-muted">
            {rich('toolAuthorization.nodeSelector', { selector: <code className="select-all font-mono">{selector}</code> })}
          </p>
        )}
        {policy && !policy.exists && (
          <>
            <p data-authorization-absent className="mt-2 text-fw-control text-fw-text-muted">{t('toolAuthorization.absent')}</p>
            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
              <button type="button" data-authorization-management disabled={!canUseTemplate} onClick={() => setChoosing(true)} className="fw-button fw-button-compact">{t('toolAuthorization.management.open')}</button>
              <p data-authorization-management-help className="min-w-0 flex-[1_1_16rem] text-fw-small text-fw-text-muted">
                {t(generatedDraft ? 'toolAuthorization.management.review' : canUseTemplate || saving ? 'toolAuthorization.management.help' : 'toolAuthorization.management.unsaved')}
              </p>
            </div>
            {choosing && <ManagementAgentsDialog initial={generatedDraft ? generated.agents : []} onChoose={useManagementTemplate} onClose={() => setChoosing(false)} />}
          </>
        )}
        {policy?.error && (
          <p role="alert" data-authorization-invalid className="mt-2 break-words text-fw-control text-fw-danger">{t('toolAuthorization.invalid', { error: policy.error })}</p>
        )}
        {policy?.warnings?.length && !saveResult && text === loadedTextRef.current ? (
          <p role="status" className="mt-2 break-words text-fw-small text-fw-warning">{policy.warnings.join(' ')}</p>
        ) : null}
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
        <div className="mt-4 shrink-0 rounded-fw-md border border-fw-border bg-fw-surface-sunken/60 px-3 py-2" data-authorization-expanded-preview>
          <button type="button" onClick={() => setPreviewOpen((open) => !open)} aria-expanded={previewOpen} className="flex w-full items-center gap-1.5 text-left text-fw-small font-medium text-fw-text-strong">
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
                  <RuleList rules={preview.rules} selfOnlyRules={preview.selfOnlyRules} emptyText={t('toolAuthorization.noRulesGenerated')} />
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
