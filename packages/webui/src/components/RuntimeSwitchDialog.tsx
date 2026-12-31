import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import FormDialog from './FormDialog'
import { useI18n } from '../i18n/react'
import { formatRuntimeSwitchBring, readRuntimeSwitchPreview, type RuntimeSwitchPreview } from '../runtimeSwitch'

type RuntimeSwitchPostResult =
  | { ok: true; preview: RuntimeSwitchPreview }
  | { ok: false; status: number; error?: string }

async function postRuntime(
  sessionId: string,
  body: { runtime: string; preview: boolean; from?: string; historyVersion?: number; nextMessageSeq?: number },
  signal?: AbortSignal,
): Promise<RuntimeSwitchPostResult> {
  const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/runtime`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const error = payload && typeof payload === 'object' && !Array.isArray(payload)
      && typeof (payload as { error?: unknown }).error === 'string'
      ? (payload as { error: string }).error
      : undefined
    return { ok: false as const, status: response.status, error }
  }
  const preview = readRuntimeSwitchPreview(payload)
  return preview ? { ok: true as const, preview } : { ok: false as const, status: response.status }
}

export interface RuntimeSwitchDialogProps {
  sessionId: string
  currentLabel: string
  target: { value: string; label: string }
  /** The switch was made; `onClose` follows. */
  onSwitched?: () => void
  onClose: () => void
}

/** Confirms a runtime switch after reading its preview, then commits it with the preview's stamps. */
export default function RuntimeSwitchDialog({ sessionId, currentLabel, target, onSwitched, onClose }: RuntimeSwitchDialogProps) {
  const { t } = useI18n()
  const [preview, setPreview] = useState<RuntimeSwitchPreview | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingError, setLoadingError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const previewAbort = useRef<AbortController | null>(null)
  const targetExternal = target.value !== 'foxwarm'

  const loadPreview = useCallback(async () => {
    previewAbort.current?.abort()
    const controller = new AbortController()
    previewAbort.current = controller
    setLoading(true)
    setLoadingError('')
    setSubmitError('')
    setPreview(null)
    try {
      const result = await postRuntime(sessionId, { runtime: target.value, preview: true }, controller.signal)
      if (controller.signal.aborted) return
      if (!result.ok) {
        setLoadingError(result.error || t('composer.runtimeSwitch.error.preview', { status: result.status }))
        return
      }
      setPreview(result.preview)
    } catch {
      if (!controller.signal.aborted) setLoadingError(t('common.unreachable'))
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [sessionId, target.value, t])

  useEffect(() => {
    void loadPreview()
    return () => previewAbort.current?.abort()
  }, [loadPreview])

  const submit = async () => {
    if (!preview || loading || submitting) return
    setSubmitting(true)
    setSubmitError('')
    try {
      const result = await postRuntime(sessionId, {
        runtime: target.value,
        preview: false,
        from: preview.from,
        historyVersion: preview.historyVersion,
        nextMessageSeq: preview.nextMessageSeq,
      })
      if (!result.ok) {
        setSubmitting(false)
        setSubmitError(result.error || t('composer.runtimeSwitch.error.switch', { status: result.status }))
        return
      }
      onSwitched?.()
      onClose()
    } catch {
      setSubmitting(false)
      setSubmitError(t('common.unreachable'))
    }
  }

  const issueLines = preview ? [
    preview.omitted > 0
      ? target.value === 'foxwarm'
        ? t('composer.runtimeSwitch.nativeOverflow', { count: preview.omitted })
        : t('composer.runtimeSwitch.omitted', { count: preview.omitted })
      : '',
    preview.pruned > 0 ? t('composer.runtimeSwitch.pruned', { count: preview.pruned }) : '',
  ].filter(Boolean) : []

  return (
    <FormDialog
      data-runtime-switch-dialog
      title={t('composer.runtimeSwitch.title')}
      description={(
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="min-w-0 break-words font-medium text-fw-text-strong">{currentLabel}</span>
          <span aria-hidden="true">→</span>
          <span className="min-w-0 break-words font-medium text-fw-text-strong">{target.label}</span>
        </span>
      )}
      submitLabel={t('composer.runtimeSwitch.confirm', { name: target.label })}
      busy={submitting}
      canSubmit={!!preview && !loading && !loadingError}
      error={submitError}
      onSubmit={() => { void submit() }}
      onClose={onClose}
    >
      <div className="space-y-3">
        {loading ? (
          <p role="status" className="flex items-center gap-2 text-fw-text-muted">
            <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" />
            {t('composer.runtimeSwitch.loading')}
          </p>
        ) : loadingError ? (
          <div role="alert" className="space-y-2">
            <p className="break-words text-fw-danger">{loadingError}</p>
            <button type="button" className="fw-button fw-button-compact" onClick={() => { void loadPreview() }}>{t('common.retry')}</button>
          </div>
        ) : preview ? (
          <div data-runtime-switch-preview className="space-y-2">
            <p className="text-fw-ui text-fw-text">{formatRuntimeSwitchBring(preview)}</p>
            {preview.interrupted ? (
              <p role="alert" className="rounded-fw-md bg-fw-warning-surface px-3 py-2 text-fw-warning">
                {t('composer.runtimeSwitch.interrupted')}
              </p>
            ) : null}
            {issueLines.length > 0 ? (
              <ul className="list-disc space-y-1 pl-5 text-fw-small text-fw-text-muted">
                {issueLines.map(line => <li key={line}>{line}</li>)}
              </ul>
            ) : null}
          </div>
        ) : null}
        {targetExternal ? (
          <div data-runtime-switch-external className="space-y-1.5 border-t border-fw-border pt-3 text-fw-small text-fw-text-muted">
            {issueLines.length > 0 && <p>{t('composer.runtimeSwitch.externalLimit')}</p>}
            <p>{t('composer.runtimeSwitch.externalRestrictions')}</p>
          </div>
        ) : null}
        {submitError && !submitting && preview ? (
          <button type="button" className="fw-button fw-button-compact" onClick={() => { void loadPreview() }}>
            {t('composer.runtimeSwitch.refreshPreview')}
          </button>
        ) : null}
      </div>
    </FormDialog>
  )
}
