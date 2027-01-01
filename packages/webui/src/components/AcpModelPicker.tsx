import { ChevronDown, Clock3 } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { type AcpField, type ExternalRuntime, externalContextUsage, externalCostEstimate } from '../agentCreation'
import { formatCount } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { ModelFamilyMark } from './BrandMarks'
import { clampAnchoredMenuHorizontally, menuPortalContainer, readHorizontalViewportBounds, useAnchorBox, useMenuDismissal } from './menuPositioning'
import { RuntimeSwitchEntry, useRuntimeSwitch } from './RuntimeSwitch'
import Select, { type SelectOption } from './Select'

export type ChangeAcpSelection = (field: AcpField, value: string | null, signal: AbortSignal) => Promise<void>

const usageLabels = {
  inputTokens: 'composer.externalRuntime.input',
  outputTokens: 'composer.externalRuntime.output',
  cachedReadTokens: 'composer.externalRuntime.read',
  cachedWriteTokens: 'composer.externalRuntime.write',
  thoughtTokens: 'composer.externalRuntime.thought',
  totalTokens: 'composer.externalRuntime.total',
} as const

export default function AcpModelPicker({ name, subject, runtime, disabled, onChange }: {
  name: string
  /** In the phone's Chat header the picker is the line below the title: this, then the runtime. */
  subject?: string
  runtime?: ExternalRuntime
  disabled: boolean
  onChange?: ChangeAcpSelection
}) {
  const { t } = useI18n()
  const runtimeSwitch = useRuntimeSwitch()
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDialogElement>(null)
  const request = useRef<AbortController | null>(null)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const last = runtime?.lastResult
  const context = externalContextUsage(last)
  const cost = externalCostEstimate(last)
  const estimate = cost && `${formatCount(cost.amount, { maximumSignificantDigits: 6 })} ${cost.currency}`
  const counts = (Object.keys(usageLabels) as (keyof typeof usageLabels)[]).flatMap(key => {
    const value = last?.source === 'acp' ? last.usage?.[key] : undefined
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? [{ key, value }] : []
  })
  const { selection, configOptions, pendingModel, pendingThoughtLevel } = runtime || {}
  const pending = pendingModel || pendingThoughtLevel
  const follow = t('composer.externalRuntime.follow', { name })
  const title = t('composer.externalRuntime.details', { name })
  const model = configOptions?.model
  const effort = configOptions?.thoughtLevel
  const effortName = (value?: string) => effort?.options.find(choice => choice.value === value)?.name || value
  const observed = [runtime?.model, effortName(runtime?.thoughtLevel)].filter(Boolean).join(' · ')
  const unavailable = (field: AcpField) => {
    const selected = selection?.[field]
    const selector = configOptions?.[field]
    return !!selected && !!configOptions && !selector?.options.some(option => option.value === selected)
  }
  const needsChoice = unavailable('model') || !pendingModel && unavailable('thoughtLevel')
  const available = !!(model || effort || selection || pending || context || estimate || counts.length)
  const anchor = useAnchorBox(trigger.current, open && available)
  useMenuDismissal({ open, menuRef: panel, insideRefs: [trigger], onDismiss: () => {
    if (panel.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true })
    setOpen(false)
  } })
  useEffect(() => { if (!available) setOpen(false) }, [available])
  const visible = !!anchor
  useEffect(() => { if (visible) panel.current?.focus({ preventScroll: true }) }, [visible])
  useEffect(() => () => request.current?.abort(), [])

  if (!available) {
    const label = <>{name} · {observed || t('composer.externalRuntime.configuredModel')}</>
    const managed = t('composer.externalRuntime.title', { name })
    if (subject && !runtimeSwitch?.menu) return <span className="min-w-0 truncate" title={managed}>{subject} · {label}</span>
    if (!runtimeSwitch?.menu) return <span className="min-w-0 truncate px-2 text-xs text-fw-text-muted" title={managed}>{label}</span>
    // Nothing to show in a panel yet, so the label opens the runtime menu itself.
    return <button type="button" data-runtime-switch-trigger aria-haspopup="menu" title={managed}
      className={subject ? 'foxwarm-header-model-trigger' : 'foxwarm-touch-target inline-flex h-8 min-w-0 max-w-[30rem] shrink items-center gap-1.5 rounded-fw-control px-2.5 text-fw-control text-fw-text-muted hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring'}
      onClick={event => { runtimeSwitch.refresh(); runtimeSwitch.openMenu(event.currentTarget, true) }}>
      {subject && <><span className="foxwarm-header-model-subject">{subject}</span><span aria-hidden="true" className="shrink-0 px-1">·</span></>}
      <span className="truncate">{label}</span>
      <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
    </button>
  }

  async function change(field: AcpField, value: string) {
    if (request.current || !onChange || disabled) return
    const controller = new AbortController()
    request.current = controller
    setSaving(true)
    setError(null)
    try {
      await onChange(field, value || null, controller.signal)
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t('chat.error.updateModel'))
    } finally {
      request.current = null
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  function selector(field: AcpField, label: string) {
    const offered = configOptions?.[field]
    const value = selection?.[field] || ''
    // An override must always be clearable, including after Clear or an option disappearing.
    if (!value && (!offered || field === 'thoughtLevel' && pendingModel)) return null
    const choices: SelectOption[] = [{ value: '', label: follow }]
    if (offered && !(field === 'thoughtLevel' && pendingModel)) {
      for (const choice of offered.options) choices.push({ value: choice.value, label: choice.group ? `${choice.group} · ${choice.name}` : choice.name })
    }
    if (value && !choices.some(option => option.value === value)) {
      choices.push({ value, label: unavailable(field) ? t('composer.externalRuntime.unavailable', { value }) : value, disabled: true })
    }
    return <>
      <label htmlFor={`${id}-${field}`} className="text-xs text-fw-text-muted">{label}</label>
      <Select id={`${id}-${field}`} aria-label={label} data-acp-selector={field} className="h-8 w-full rounded-md border border-fw-border bg-fw-surface px-2 text-[13px] text-fw-text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring disabled:opacity-60"
        value={value} options={choices} onChange={next => void change(field, next)} disabled={saving || disabled || !onChange} />
    </>
  }

  const horizontal = anchor && clampAnchoredMenuHorizontally({ anchorLeft: anchor.left, anchorRight: anchor.right, menuWidth: 344, viewport: readHorizontalViewportBounds(), align: 'start' })
  const above = !!anchor && anchor.top >= window.innerHeight - anchor.bottom
  const nextModel = selection?.model
  const selectedName = model?.options.find(item => item.value === nextModel)?.name || nextModel
  const display = pendingModel ? selectedName || follow : runtime?.model || selectedName || name
  const displayEffort = pendingModel ? null : pendingThoughtLevel ? effortName(selection?.thoughtLevel) || follow : effortName(runtime?.thoughtLevel)
  return <>
    <button type="button" ref={trigger} data-acp-trigger aria-expanded={open} aria-controls={open ? id : undefined} aria-haspopup="dialog"
      className={`foxwarm-model-selector-trigger ${subject ? 'foxwarm-header-model-trigger' : 'inline-flex h-8 min-w-0 max-w-[30rem] shrink items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-fw-text-muted hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring'}`}
      onClick={() => setOpen(!open)} title={observed ? `${title} · ${observed}` : title}>
      {pending && <Clock3 size={14} className={`shrink-0 ${needsChoice ? 'text-fw-warning' : 'text-fw-accent'}`} aria-label={t(needsChoice ? 'composer.externalRuntime.reselect' : 'composer.externalRuntime.pending')} />}
      {subject ? <><span className="foxwarm-header-model-subject">{subject}</span><span aria-hidden="true" className="shrink-0 px-1">·</span>
        <span className="min-w-0 truncate">{name}{display !== name && ` · ${display}`}</span></>
      : <span className="truncate"><span className="font-medium text-fw-text-strong">{display}</span>{displayEffort && ` · ${displayEffort}`}{display !== name && ` · ${name}`}{estimate && ` · ${estimate}`}</span>}
      <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
    </button>
    {anchor && horizontal && createPortal(
      <dialog open id={id} ref={panel} aria-label={title} tabIndex={-1} data-acp-panel
        className="fw-popover fixed z-[1000] m-0 overflow-y-auto overscroll-contain p-0 text-sm text-fw-text outline-none"
        style={{ left: horizontal.left, width: Math.min(344, horizontal.maxWidth), top: above ? 'auto' : anchor.bottom + 6, bottom: above ? window.innerHeight - anchor.top + 6 : 'auto', maxHeight: Math.max(0, (above ? anchor.top : window.innerHeight - anchor.bottom) - 14) }}>
        <div className="border-b border-fw-border bg-fw-surface-sunken px-3 py-2">
          <div className="flex items-center gap-2 text-[13px] font-semibold text-fw-text-strong"><ModelFamilyMark modelId={runtime?.model} />{title}</div>
          {observed && <div className="mt-1 break-words text-xs text-fw-text-muted">{t('composer.externalRuntime.observed', { value: observed })}</div>}
        </div>
        {(selection || model || effort || pending || error) && <div className="space-y-2 p-3">
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
            {selector('model', t('composer.externalRuntime.model'))}
            {selector('thoughtLevel', t('composer.externalRuntime.effort'))}
          </div>
          {needsChoice ? <div role="alert" className="text-xs text-fw-warning">{t('composer.externalRuntime.reselect')}</div>
            : pending && <div role="status" className="text-xs text-fw-accent">{t(pendingModel && effort ? 'composer.externalRuntime.modelPending' : 'composer.externalRuntime.pending')}</div>}
          {error && <div role="alert" className="break-words text-xs text-fw-danger">{error}</div>}
        </div>}
        {(context || estimate || counts.length > 0) && <div className="space-y-2 border-t border-fw-border p-3 text-xs tabular-nums">
          {context && <div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2"><span>{t('composer.externalRuntime.context')}</span><span data-acp-context>{formatCount(context.usedTokens)} / {formatCount(context.capacityTokens)} · {formatCount(context.usedTokens / context.capacityTokens, { style: 'percent', maximumFractionDigits: 1 })}</span></div>
            <div className="mt-1.5 h-1 overflow-hidden rounded bg-fw-border"><div className="h-full rounded bg-fw-accent" style={{ width: `${Math.min(100, context.usedTokens * 100 / context.capacityTokens)}%` }} /></div>
          </div>}
          {estimate && <div className="flex flex-wrap justify-between gap-x-2"><span>{t('composer.externalRuntime.cost')}</span><span data-acp-cost>{estimate}</span></div>}
          {counts.length > 0 && <div data-acp-turn>
            <div className="pt-1 font-medium text-fw-text-strong">{t('composer.externalRuntime.turn')}</div>
            <dl className="mt-1.5 grid grid-cols-2 gap-x-5 gap-y-1">
              {counts.map(({ key, value }) => <div key={key} className="flex flex-wrap justify-between gap-x-1"><dt className="text-fw-text-muted">{t(usageLabels[key])}</dt><dd>{formatCount(value)}</dd></div>)}
            </dl>
          </div>}
        </div>}
        {runtimeSwitch?.menu && <div className="flex border-t border-fw-border px-2 py-1.5">
          <RuntimeSwitchEntry trigger={trigger.current} onOpen={() => setOpen(false)} />
        </div>}
      </dialog>, menuPortalContainer(trigger.current),
    )}
  </>
}
