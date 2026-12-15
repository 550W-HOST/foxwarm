import { useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useI18n } from '../i18n/react'
import type { FieldSource } from '../setupModels'

const fieldBase = 'min-w-0 rounded-lg border border-fw-border-strong bg-fw-input text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 disabled:opacity-60'
export const modelFieldClass = `${fieldBase} h-[38px] px-3 text-sm`
export const modelInlineFieldClass = `${fieldBase} h-[30px] px-2.5 text-xs`

// Full-page dialogs must escape the workbench pane's clipping and stacking context.
export function ModelDialog({ children, onClose, ...attributes }: {
  children: ReactNode
  onClose?: () => void
  'aria-labelledby': string
  [key: `data-${string}`]: string | boolean
}) {
  useEffect(() => {
    if (!onClose) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return createPortal(
    <div
      {...attributes}
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose?.()
      }}
    >
      {children}
    </div>,
    document.body
  )
}

const SERVICE_COLORS: Record<string, string> = {
  openai: '#10a37f',
  anthropic: '#c96442',
  google: '#4285f4',
  gemini: '#4285f4',
  deepseek: '#4d6bfe',
  openrouter: '#6b7280',
  xai: '#1f2937',
  moonshot: '#0f172a',
  kimi: '#0f172a',
  zhipu: '#3859ff',
  glm: '#3859ff',
  qwen: '#615ced',
  dashscope: '#615ced',
  minimax: '#e2364f',
  mistral: '#f97316',
  groq: '#f55036',
  ollama: '#475569',
  lmstudio: '#334155',
}

export function serviceColor(serviceId: string | null | undefined, fallbackKey?: string): string {
  const key = (serviceId || fallbackKey || '').toLowerCase()
  if (SERVICE_COLORS[key]) return SERVICE_COLORS[key]
  for (const [k, color] of Object.entries(SERVICE_COLORS)) {
    if (key.includes(k)) return color
  }
  return '#6366f1'
}

export function serviceLetter(label: string): string {
  const clean = label.trim()
  if (!clean) return '?'
  return clean[0].toUpperCase()
}

export function ServiceAvatar({
  serviceId,
  label,
  size = 'md',
}: {
  serviceId?: string | null
  label: string
  size?: 'sm' | 'md' | 'lg'
}) {
  const dim = size === 'sm' ? 'h-6 w-6 text-xs rounded-md' : size === 'lg' ? 'h-9 w-9 text-sm rounded-lg' : 'h-8 w-8 text-xs rounded-lg'
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center font-semibold text-white shadow-sm ${dim}`}
      style={{ backgroundColor: serviceColor(serviceId, label) }}
    >
      {serviceLetter(label)}
    </span>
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
