import { useEffect, useRef, useState } from 'react'
import { API_BASE_PATH } from '../config'
import type { Session } from './SessionListCore'
import { listenForFocusIntoFrame } from './menuPositioning'
import { useI18n } from '../i18n/react'
import { t } from '../i18n/core'

type SessionSearchResponse = { sessions?: Session[]; hasMore?: boolean }
type SessionByIdResponse = { results?: Array<{ requestedId?: string; session?: Session | null }> }

type SessionSelectorProps = {
  value: string | null
  onChange: (sessionId: string | null) => void
  allowUnassigned?: boolean
  placeholder?: string
  disabled?: boolean
  /** Opens the results above the field, at the bottom of a dialog. */
  upward?: boolean
}

function displaySession(session: Session): string {
  return session.displayName?.trim() || session.id
}

function sessionLabel(session: Session): string {
  const agent = session.agent || 'main'
  return `${displaySession(session)} · ${agent} · ${session.id}`
}

async function readJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${API_BASE_PATH}${path}`, { signal })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload?.error || t('sessionSelector.requestFailed', { status: response.status }))
  return payload as T
}

export default function SessionSelector({ value, onChange, allowUnassigned = false, placeholder, disabled = false, upward }: SessionSelectorProps) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const [options, setOptions] = useState<Session[]>([])
  const [selected, setSelected] = useState<Session | null>(null)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [highlightedIndex, setHighlightedIndex] = useState(-1)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!value) {
      setSelected(null)
      setError('')
      return
    }
    if (selected?.id === value || selected?.aliases?.includes(value)) return
    setSelected(null)
    setError('')
    const controller = new AbortController()
    void fetch(`${API_BASE_PATH}/session-list/by-id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [value], includePaths: false }),
      signal: controller.signal,
    }).then(async response => {
      const payload = await response.json().catch(() => ({})) as SessionByIdResponse
      if (!response.ok) throw new Error(payload?.results ? t('sessionSelector.loadFailed') : t('sessionSelector.requestFailed', { status: response.status }))
      const next = payload.results?.[0]?.session || null
      if (controller.signal.aborted) return
      if (next) setSelected(next)
      else onChange(null)
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t('sessionSelector.loadFailed'))
    })
    return () => controller.abort()
  }, [onChange, value])

  useEffect(() => {
    const normalized = query.trim()
    setOptions([])
    setHighlightedIndex(-1)
    setError('')
    if (!normalized) {
      setLoading(false)
      return
    }
    setLoading(true)
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ q: normalized, limit: '50' })
      void readJson<SessionSearchResponse>(`/session-list/search?${params}`, controller.signal).then(payload => {
        if (!controller.signal.aborted) setOptions(payload.sessions || [])
      }).catch(cause => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t('sessionSelector.searchFailed'))
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    }, 120)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [query])

  useEffect(() => {
    setHighlightedIndex(options.length ? 0 : -1)
  }, [options, query])

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    const stopFrameFocus = listenForFocusIntoFrame(() => setOpen(false))
    return () => { stopFrameFocus(); document.removeEventListener('pointerdown', handlePointerDown) }
  }, [])

  const choose = (session: Session | null) => {
    setSelected(session)
    setQuery('')
    setOpen(false)
    setError('')
    onChange(session?.id || null)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      setHighlightedIndex(-1)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!open || options.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      setHighlightedIndex(current => {
        const offset = event.key === 'ArrowDown' ? 1 : -1
        return (current + offset + options.length) % options.length
      })
      return
    }
    if (event.key === 'Enter' && open) {
      event.preventDefault()
      event.stopPropagation()
      if (options[highlightedIndex]) choose(options[highlightedIndex])
    }
  }

  const hasValue = value !== null && value !== ''

  return <div ref={rootRef} data-session-selector className="relative min-w-0">
    <div className="flex min-w-0 items-center gap-2 rounded border border-fw-border bg-fw-canvas px-2 py-1.5">
      {selected && <span className="min-w-0 flex-1 truncate text-sm text-fw-text" title={sessionLabel(selected)}>{sessionLabel(selected)}</span>}
      <input
        data-session-selector-input
        data-bare-field
        value={query}
        onChange={event => { setQuery(event.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
        onKeyDown={handleKeyDown}
        disabled={disabled}
        placeholder={selected ? t('sessionSelector.change') : placeholder ?? t('sessionSelector.search')}
        className="min-w-0 flex-1 bg-transparent text-sm text-fw-text outline-none placeholder:text-fw-text-muted disabled:opacity-60"
      />
      {allowUnassigned && <button type="button" onClick={() => choose(null)} disabled={disabled || !hasValue} className="shrink-0 text-xs text-fw-text-muted hover:text-fw-text disabled:opacity-40">{t('sessionSelector.clear')}</button>}
    </div>
    {open && !disabled && <div data-session-selector-options className={`${upward ? 'bottom-full mb-1' : 'mt-1'} fw-popover fw-menu-list absolute z-30 max-h-64 w-full min-w-[18rem] overflow-y-auto`}>
      {loading && <p className="px-2 py-2 text-xs text-fw-text-muted">{t('sessionSelector.searching')}</p>}
      {error && <p role="alert" className="px-2 py-2 text-xs text-fw-danger">{error}</p>}
      {!loading && !error && !query.trim() && <p className="px-2 py-2 text-xs text-fw-text-muted">{t('sessionSelector.typeToSearch')}</p>}
      {!loading && !error && query.trim() && options.length === 0 && <p className="px-2 py-2 text-xs text-fw-text-muted">{t('sessionSelector.noResults')}</p>}
      {options.map((session, index) => <button key={session.id} type="button" data-session-option={session.id} onMouseEnter={() => setHighlightedIndex(index)} onClick={() => choose(session)} data-active={index === highlightedIndex ? 'true' : undefined} className="fw-menu-item block">
        <span className="block truncate">{displaySession(session)}</span>
        <span className="mt-0.5 block truncate text-fw-small text-fw-text-muted">{session.agent || 'main'} · {session.id}</span>
      </button>)}
    </div>}
  </div>
}
