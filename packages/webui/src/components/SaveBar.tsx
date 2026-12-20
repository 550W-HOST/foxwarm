import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Check } from 'lucide-react'
import { useI18n } from '../i18n/react'

/** A brief "Saved" after an instant change or a save; `markSaved` shows it, it hides by itself. */
export function useSavedStatus(durationMs = 2500) {
  const [token, setToken] = useState(0)
  useEffect(() => {
    if (!token) return
    const timer = window.setTimeout(() => setToken(0), durationMs)
    return () => window.clearTimeout(timer)
  }, [token, durationMs])
  const markSaved = useCallback(() => setToken(Date.now()), [])
  const clear = useCallback(() => setToken(0), [])
  return { saved: token > 0, markSaved, clear }
}

/**
 * "✓ Saved" beside a control or in a save bar. The live region stays mounted while hidden so
 * screen readers announce the change.
 */
export function SavedStatus({ show, className = '' }: { show: boolean; className?: string }) {
  const { t } = useI18n()
  return (
    <span role="status" aria-live="polite" data-saved-status={show || undefined} className={`inline-flex items-center gap-1 text-fw-small text-fw-success ${className}`}>
      {show ? <><Check aria-hidden="true" className="h-3.5 w-3.5" />{t('common.saved')}</> : null}
    </span>
  )
}

/**
 * The Cancel / Save row of a form, at the bottom right of the scroll area that holds the form.
 * Without a `status`, the left side says "Unsaved changes" while dirty. Save is disabled while the
 * form is clean, invalid or saving; Cancel discards the draft and is disabled while clean.
 * `sticky` keeps the bar at the bottom of a scrolling container; `surface` matches its background.
 */
export default function SaveBar({ dirty, saving, canSave = true, onSave, submit = false, onCancel, cancelWhenClean = false, saveLabel, status, sticky = false, surface = 'canvas', className = '' }: {
  dirty: boolean
  saving: boolean
  canSave?: boolean
  onSave?: () => void
  /** Save submits the enclosing form instead of calling `onSave`. */
  submit?: boolean
  onCancel?: () => void
  /** Cancel also closes a clean form, such as an editor opened by an Edit button. */
  cancelWhenClean?: boolean
  saveLabel?: string
  /** Replaces the default unsaved indicator: a save result, an error or a SavedStatus. */
  status?: ReactNode
  sticky?: boolean
  surface?: 'canvas' | 'surface'
  className?: string
}) {
  const { t } = useI18n()
  return (
    <div data-save-bar className={`flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t border-fw-border-muted py-2.5 ${sticky ? 'sticky bottom-0 z-10' : ''} ${surface === 'surface' ? 'bg-fw-surface' : 'bg-fw-canvas'} ${className}`}>
      <div className="mr-auto min-w-0 flex-[1_1_12rem] text-fw-small">
        {status ?? (dirty ? <span data-save-bar-unsaved className="inline-flex items-center gap-1.5 text-fw-text-muted"><span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-fw-warning" />{t('common.unsavedChanges')}</span> : null)}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {onCancel ? <button type="button" data-save-bar-cancel className="fw-button" disabled={(!dirty && !cancelWhenClean) || saving} onClick={onCancel}>{t('common.cancel')}</button> : null}
        <button type={submit ? 'submit' : 'button'} data-save-bar-save className="fw-button fw-button-primary" disabled={!dirty || saving || !canSave} onClick={submit ? undefined : onSave}>
          {saving ? t('common.saving') : saveLabel ?? t('common.save')}
        </button>
      </div>
    </div>
  )
}
