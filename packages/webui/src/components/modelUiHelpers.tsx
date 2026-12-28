import { useContext, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { AlertTriangle, Globe, KeyRound } from 'lucide-react'
import { OverlayOwnerVisible } from './menuPositioning'
import { createPortal } from 'react-dom'
import { useI18n } from '../i18n/react'
import { maskApiKey, type FieldSource } from '../setupModels'
import { isImeComposing } from '../sendKey'

const fieldBase = 'min-w-0 rounded-lg border border-fw-border-strong bg-fw-input text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 disabled:opacity-60'
export const modelFieldClass = `${fieldBase} h-[38px] px-3 text-sm`
export const modelInlineFieldClass = `${fieldBase} h-[30px] px-2.5 text-xs`

// Full-page dialogs must escape the workbench pane's clipping and stacking context.
// Opening moves focus into the dialog, unless a field there took it, and closing returns it.
export function ModelDialog({ children, onClose, ...attributes }: {
  children: ReactNode
  onClose?: () => void
  'aria-labelledby': string
  [key: `data-${string}`]: string | boolean
}) {
  const visible = useContext(OverlayOwnerVisible)
  const dialog = useRef<HTMLDivElement>(null)
  const opener = useRef<Element | null>(null)
  const providerRow = useRef<Element | null>(null)
  // Read while rendering: a field's autoFocus moves focus before any effect runs.
  if (visible && !opener.current) {
    opener.current = document.activeElement
    providerRow.current = document.activeElement?.closest('[data-provider-row]') ?? null
  }
  useLayoutEffect(() => {
    const element = dialog.current
    if (visible && element && !element.contains(document.activeElement)) element.focus({ preventScroll: true })
  }, [visible])
  useLayoutEffect(() => () => {
    const target = opener.current
    if (!(target instanceof HTMLElement)) return
    // After the whole commit: a discard question that leaves with this dialog closes its native
    // `<dialog>` later, which would move focus again. Focus that something else took stays there.
    queueMicrotask(() => {
      if (document.activeElement && document.activeElement !== document.body) return
      // Applying can disable or remove the opener (Add models waits for the new preview); the same
      // provider's settings button is always usable.
      const usable = target.isConnected && !target.matches(':disabled')
      const next = usable ? target : providerRow.current?.querySelector<HTMLElement>('[data-provider-settings]')
      next?.focus({ preventScroll: true })
    })
  }, [])
  useEffect(() => {
    if (!visible || !onClose) return
    const onKeyDown = (event: KeyboardEvent) => {
      // An input method's Escape cancels its candidates; a popup or native dialog on top takes its own.
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event) || (event.target as Element | null)?.closest?.('dialog')) return
      // Otherwise the same key press would also dismiss a confirmation that closing opens.
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, visible])

  if (!visible) return null
  return createPortal(
    <div
      {...attributes}
      ref={dialog}
      role="dialog"
      aria-modal="true"
      tabIndex={-1}
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px] outline-none"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return
        // The press would otherwise move focus off the opener that closing just returned it to.
        event.preventDefault()
        onClose?.()
      }}
    >
      {children}
    </div>,
    document.body
  )
}

export function useModelFormatters() {
  const { t, locale } = useI18n()

  const formatList = (items: readonly string[]): string => {
    if (items.length === 0) return '—'
    try {
      return new Intl.ListFormat(locale, { type: 'conjunction', style: 'narrow' }).format(items)
    } catch {
      return items.join(', ')
    }
  }

  const protocolLabel = (protocol: string | null | undefined): string => {
    switch (protocol) {
      case 'openai-responses':
        return t('setup.models.protocol.openai-responses')
      case 'openai':
        return t('setup.models.protocol.openai')
      case 'openai-ws':
        return t('setup.models.protocol.openai-ws')
      case 'openai-completions':
        return t('setup.models.protocol.openai-completions')
      case 'anthropic':
        return t('setup.models.protocol.anthropic')
      default:
        return protocol || ''
    }
  }

  const effortLabel = (level: string): string => {
    switch (level) {
      case 'none':
        return t('setup.models.effort.none')
      case 'low':
        return t('setup.models.effort.low')
      case 'medium':
        return t('setup.models.effort.medium')
      case 'high':
        return t('setup.models.effort.high')
      case 'xhigh':
        return t('setup.models.effort.xhigh')
      case 'max':
        return t('setup.models.effort.max')
      default:
        return level
    }
  }

  const formatEffortRange = (allowed: readonly string[] | undefined): string => {
    if (!allowed || allowed.length === 0) return '—'
    if (allowed.length === 1) return effortLabel(allowed[0])
    return `${effortLabel(allowed[0])}–${effortLabel(allowed[allowed.length - 1])}`
  }

  const formatInputModalities = (imageInput: boolean, audioInput: boolean): string => {
    if (imageInput && audioInput) return t('setup.models.input.textImagesAudio')
    if (imageInput) return t('setup.models.input.textImages')
    if (audioInput) return t('setup.models.input.textAudio')
    return t('setup.models.input.textOnly')
  }

  const sourceLabel = (source: FieldSource | string, field?: string): string => {
    switch (source) {
      case 'model':
        return t('setup.models.sheet.src.model')
      case 'provider':
        return t('setup.models.sheet.src.provider')
      case 'defaults':
        return t('setup.models.sheet.src.defaults')
      case 'app':
        return t('setup.models.sheet.src.app')
      case 'builtin':
        return field === 'pricing' ? t('setup.models.sheet.src.listPrice') : t('setup.models.sheet.src.builtin')
      case 'family':
        return t('setup.models.sheet.src.family')
      case 'account':
        return 'ChatGPT'
      case 'standard':
        return t('setup.models.sheet.src.standard')
      default:
        return source
    }
  }

  return { protocolLabel, effortLabel, formatEffortRange, formatInputModalities, sourceLabel, formatList }
}

export function SourcePill({
  source,
  field,
  customLabel,
}: {
  source: FieldSource | string
  field?: string
  customLabel?: string
}) {
  const { sourceLabel } = useModelFormatters()
  const label = customLabel ?? sourceLabel(source, field)
  const tone =
    source === 'builtin' || source === 'family'
      ? 'bg-fw-special-surface text-fw-special border-fw-special-border'
      : source === 'model' || source === 'provider' || source === 'defaults' || source === 'app'
        ? 'bg-fw-accent-surface text-fw-accent border-fw-accent-border'
        : 'bg-fw-surface-sunken text-fw-text-muted border-fw-border'
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${tone}`}>
      {label}
    </span>
  )
}

/** The key of a connection: missing secrets first, then the secret name, a placeholder, a masked key or none. */
/** Marks a model that searches the web itself, so a user looking for one can find it. */
export function WebSearchBadge() {
  const { t } = useI18n()
  return (
    <span data-model-web-search title={t('setup.models.badge.webSearchTitle')}
      className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-fw-border bg-fw-surface-sunken px-1.5 py-0.5 text-[10px] font-medium text-fw-text">
      <Globe className="h-3 w-3" aria-hidden="true" />{t('setup.models.badge.webSearch')}
    </span>
  )
}

export function ApiKeyChip({ apiKey, missingSecrets = [] }: { apiKey: string | undefined; missingSecrets?: readonly string[] }) {
  const { t } = useI18n()
  const masked = maskApiKey(apiKey)
  if (missingSecrets.length > 0) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-fw-danger-border bg-fw-danger-surface px-2.5 py-0.5 text-xs text-fw-danger">
        <AlertTriangle className="h-3 w-3" />
        {t('setup.models.missingSecret', { names: missingSecrets.join(', ') })}
      </span>
    )
  }
  if (masked.kind === 'secret') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-fw-border bg-fw-surface-sunken px-2.5 py-0.5 text-xs text-fw-text">
        <KeyRound className="h-3 w-3 text-fw-text-muted" />
        {t('setup.models.secretKey', { name: masked.text })}
      </span>
    )
  }
  if (masked.kind === 'placeholder') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-fw-warning-border bg-fw-warning-surface px-2.5 py-0.5 text-xs text-fw-warning">
        <KeyRound className="h-3 w-3" />
        {t('setup.models.placeholderKey')}
      </span>
    )
  }
  if (masked.kind === 'key') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-fw-border bg-fw-surface-sunken px-2.5 py-0.5 font-mono text-xs text-fw-text">
        <KeyRound className="h-3 w-3 text-fw-text-muted" />
        {masked.text}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-fw-border bg-fw-surface-sunken px-2.5 py-0.5 text-xs text-fw-text-muted">
      <KeyRound className="h-3 w-3" />
      {t('setup.models.noKey')}
    </span>
  )
}

export function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJsonValue(v, b[i]))
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aObj = a as Record<string, unknown>
    const bObj = b as Record<string, unknown>
    const keys = new Set([...Object.keys(aObj), ...Object.keys(bObj)])
    for (const k of keys) {
      if (!sameJsonValue(aObj[k], bObj[k])) return false
    }
    return true
  }
  return false
}
