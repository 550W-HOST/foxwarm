// New agent's first step: choose what the Agent is for, seeing a sample result, its permissions
// and what is still missing before anything is created. Loaded when New agent opens.
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { AlertTriangle, ArrowLeft, BookOpenCheck, Bot, ChevronRight, CircleCheck, Copy, GitPullRequest, MessagesSquare, Newspaper, Plus, Stethoscope, Workflow, X, type LucideIcon } from 'lucide-react'
import { readAgentTemplates, type AgentTemplate, type AgentTemplateEntry, type AgentTemplateNeed } from '../agentTemplates'
import { makeApiUrl } from '../config'
import type { ManagementSection } from '../management/sections'
import type { WebUiNodeTarget } from '../nodeTargets'
import { useI18n } from '../i18n/react'
import { useMasterNodeOffered } from '../masterNode'
import { MarkdownContent } from './AssistantMarkdown'
import { TimerMessage } from './AgentTemplateFields'
import SetupLoadState from './SetupLoadState'

const ICONS: Record<AgentTemplate['icon'], LucideIcon> = {
  workflow: Workflow, 'git-pull-request': GitPullRequest, stethoscope: Stethoscope, 'book-open-check': BookOpenCheck, 'messages-square': MessagesSquare, newspaper: Newspaper, bot: Bot,
}
const NEEDS = {
  node: { label: 'agentCreation.templates.need.node', missing: 'agentCreation.templates.missing.node', action: 'agentCreation.templates.addNode', section: 'nodes' },
  channel: { label: 'agentCreation.templates.need.channel', missing: 'agentCreation.templates.missing.channel', action: 'agentCreation.templates.addChannel', section: 'channels' },
  webSearchModel: { label: 'agentCreation.templates.need.webSearchModel', missing: 'agentCreation.templates.missing.webSearchModel', action: 'agentCreation.templates.openModels', section: 'models' },
} as const

// The dialog's `sm:` classes switch at the same width.
const PHONE = '(max-width: 639px)'
function usePhoneLayout() {
  return useSyncExternalStore(onChange => {
    const query = window.matchMedia(PHONE)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, () => window.matchMedia(PHONE).matches)
}

/** What has to be set up first; a template that also works on master can do without another Node where there is a master. */
const needsOf = (template: AgentTemplate, noMaster: boolean) => template.needs.filter(need => need !== 'node' || !template.masterLabel || noMaster)

/** What the installation has; null while unknown. */
type Readiness = Record<AgentTemplateNeed, boolean | null>

function useReadiness(nodes: readonly WebUiNodeTarget[], webSearchModel: boolean | null): Readiness {
  const noMaster = useMasterNodeOffered() === false
  const [channel, setChannel] = useState<boolean | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    fetch(makeApiUrl('/setup/status'), { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(payload => {
        if (!payload || controller.signal.aborted) return
        setChannel(Array.isArray(payload.channels) ? payload.channels.some((row: { managed?: boolean; enabled?: boolean; configured?: boolean }) => row.managed && row.enabled && row.configured) : null)
      }).catch(() => {})
    return () => controller.abort()
  }, [])
  // An empty list is still loading, unless the directory answered that there is no master either.
  return { channel, webSearchModel, node: nodes.length ? nodes.some(node => node.id !== 'master') : noMaster ? false : null }
}

function Detail({ template, ready, onOpenSection }: { template: AgentTemplate; ready: Readiness; onOpenSection?: (section: ManagementSection) => void }) {
  const { t } = useI18n()
  const Icon = ICONS[template.icon]
  const needs = needsOf(template, useMasterNodeOffered() === false)
  const part = (title: string, children: ReactNode) => <section className="mt-4"><h3 className="text-fw-control font-semibold text-fw-text-strong">{title}</h3><div className="mt-1 text-fw-control text-fw-text">{children}</div></section>
  return (
    <div data-agent-template-detail={template.id}>
      <div className="flex items-center gap-2.5"><Icon className="h-5 w-5 shrink-0 text-fw-accent" aria-hidden="true" /><h2 className="text-fw-title font-semibold text-fw-text-strong">{template.name}</h2></div>
      <div className="mt-3 rounded-fw-md border border-fw-border bg-fw-surface-sunken px-3.5 py-3 text-fw-control text-fw-text">
        <p className="mb-1.5 text-fw-small text-fw-text-muted">{t('agentCreation.templates.sample')}</p>
        {/* Line breaks inside a sample's paragraph are part of its layout. */}
        <MarkdownContent text={template.sample.replace(/([^\n])\n(?!\n)/g, '$1  \n')} />
      </div>
      {part(t('agentCreation.templates.firstRun'), template.firstRun)}
      {part(t('agentCreation.permissions.title'), template.permissionReason)}
      {template.timer ? part(t('agentCreation.templates.schedule'), <>
        <p>{t('agentCreation.templates.scheduleOff', { schedule: template.timerLabel! })}</p>
        <TimerMessage text={template.timerMessage!} />
      </>) : null}
      {needs.length ? part(t('agentCreation.templates.needs'), (
        <ul className="space-y-1">
          {needs.map(need => (
            <li key={need} className="flex flex-wrap items-center gap-x-1.5" data-agent-template-need={need} data-ready={ready[need] ?? undefined}>
              {ready[need] === false ? <AlertTriangle className="h-4 w-4 shrink-0 text-fw-warning" aria-hidden="true" /> : ready[need] ? <CircleCheck className="h-4 w-4 shrink-0 text-fw-success" aria-hidden="true" /> : null}
              {t(NEEDS[need].label)}
              {ready[need] === null ? null : <span className="text-fw-text-muted">{t(ready[need] ? 'agentCreation.templates.ready' : 'agentCreation.templates.notReady')}</span>}
              {ready[need] === false && onOpenSection ? <button type="button" className="font-medium text-fw-accent hover:underline" onClick={() => onOpenSection(NEEDS[need].section)}>{t(NEEDS[need].action)}</button> : null}
            </li>
          ))}
        </ul>
      )) : null}
    </div>
  )
}

export default function AgentTemplateChooser({ nodes, initial, canCopy, onChoose, onCopyAgent, onClose, closeLabel, onOpenSection }: {
  nodes: readonly WebUiNodeTarget[]
  /** The template to show again after Back. */
  initial?: string
  /** Whether there is another Agent to copy. */
  canCopy: boolean
  /** Null for a blank Agent. `searchesWeb`: whether the default model does; null while unknown. */
  onChoose: (template: AgentTemplate | null, searchesWeb: boolean | null) => void
  onCopyAgent: () => void
  onClose: () => void
  closeLabel: string
  onOpenSection?: (section: ManagementSection) => void
}) {
  const { t, locale } = useI18n()
  const phone = usePhoneLayout()
  const [entries, setEntries] = useState<AgentTemplateEntry[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [searchesWeb, setSearchesWeb] = useState<boolean | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    fetch(makeApiUrl('/agent-templates'), { signal: controller.signal })
      .then(async response => {
        const payload = await response.json().catch(() => null)
        if (!response.ok || !Array.isArray(payload?.templates)) throw new Error(payload?.error || t('common.requestFailed', { status: response.status }))
        setEntries(payload.templates)
        setSearchesWeb(payload.defaultModelSearchesWeb ?? null)
      })
      .catch(cause => { if (!controller.signal.aborted) setLoadError(cause instanceof Error ? cause.message : String(cause)) })
    return () => controller.abort()
  }, [attempt])
  const { builtIn, shared, invalid } = useMemo(() => readAgentTemplates(entries ?? [], locale), [entries, locale])
  const templates = useMemo(() => [...builtIn, ...shared], [builtIn, shared])
  const [picked, setPicked] = useState<string | null>(initial ?? null)
  // A wide dialog always shows one template beside the list; a phone shows the list first.
  const shown = templates.find(template => template.id === picked) ?? (phone ? undefined : templates[0])
  const ready = useReadiness(nodes, searchesWeb)
  const noMaster = useMasterNodeOffered() === false
  const dialogRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const detailRef = useRef<HTMLDivElement>(null)
  const loaded = entries !== null
  useEffect(() => {
    // Focus may already be on Blank agent or Close by the time the templates arrive.
    if (loaded && !dialogRef.current?.contains(document.activeElement)) listRef.current?.querySelector<HTMLElement>('[aria-pressed="true"], button')?.focus({ preventScroll: true })
  }, [loaded])
  useEffect(() => { detailRef.current?.scrollTo(0, 0) }, [shown?.id])
  const detailOnly = phone && !!shown
  const use = shown ? <button type="button" data-agent-template-use className="fw-button fw-button-primary max-sm:h-11 max-sm:flex-1" onClick={() => onChoose(shown, searchesWeb)}>{t('agentCreation.templates.use')}</button> : null
  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="creation-dialog-title" data-agent-template-chooser
      className="flex h-[100dvh] w-full min-w-0 flex-col overflow-hidden bg-fw-surface pb-[var(--foxwarm-app-safe-area-bottom)] pt-[var(--foxwarm-app-safe-area-top)] sm:h-[min(720px,calc(100dvh-2rem))] sm:max-w-[880px] sm:rounded-fw-lg sm:border sm:border-fw-border sm:p-0 sm:shadow-fw-float">
      <header className="flex items-center gap-2 border-b border-fw-border-muted px-5 py-3.5">
        {detailOnly ? <button type="button" onClick={() => setPicked(null)} aria-label={t('common.back')} className="foxwarm-touch-target -ml-1 rounded-md p-1 text-fw-text-muted hover:bg-fw-hover"><ArrowLeft className="h-5 w-5" /></button> : null}
        <h1 id="creation-dialog-title" className="min-w-0 flex-1 truncate text-fw-title font-semibold text-fw-text-strong">{t('agentCreation.title.agent')}</h1>
        {detailOnly ? null : <button type="button" data-agent-template-blank className="fw-button fw-button-compact" onClick={() => onChoose(null, searchesWeb)}><Plus className="h-3.5 w-3.5" aria-hidden="true" />{t('agentCreation.templates.blank')}</button>}
        <button type="button" onClick={onClose} aria-label={closeLabel} data-tooltip className="foxwarm-touch-target foxwarm-touch-target-28 rounded-md p-1 text-fw-text-muted hover:bg-fw-hover"><X className="h-5 w-5" /></button>
      </header>
      <div className="flex min-h-0 flex-1">
        {detailOnly ? null : (
          <div ref={listRef} className="flex w-full shrink-0 flex-col gap-1 overflow-y-auto p-3 sm:w-[320px] sm:border-r sm:border-fw-border-muted">
            {loaded ? null : <SetupLoadState error={loadError} onRetry={() => { setLoadError(null); setAttempt(count => count + 1) }} />}
            {templates.map((template, index) => {
              const Icon = ICONS[template.icon]
              const missing = needsOf(template, noMaster).find(need => ready[need] === false)
              const selected = !phone && template.id === shown?.id
              return (
                <Fragment key={template.id}>
                {index === builtIn.length ? <h2 className="px-3 pb-1 pt-3 text-fw-small text-fw-text-muted">{t('agentCreation.templates.shared')}</h2> : null}
                <button type="button" data-agent-template={template.id} aria-pressed={phone ? undefined : selected} onClick={() => setPicked(template.id)}
                  className={`flex w-full items-start gap-3 rounded-fw-md border px-3 py-2.5 text-left outline-none transition-colors duration-fw focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring ${selected ? 'border-fw-accent-border bg-fw-accent-surface' : 'border-transparent hover:bg-fw-hover max-sm:border-fw-border'}`}>
                  <Icon className={`mt-0.5 h-[18px] w-[18px] shrink-0 ${selected ? 'text-fw-accent' : 'text-fw-text-muted'}`} aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-x-2 text-fw-ui font-medium text-fw-text-strong">{template.name}{missing ? <span className="rounded-full bg-fw-warning-surface px-1.5 py-0.5 text-fw-small font-normal text-fw-warning">{t(NEEDS[missing].missing)}</span> : null}</span>
                    <span className="mt-0.5 block text-fw-small text-fw-text-muted">{template.summary}</span>
                  </span>
                  {phone ? <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" /> : null}
                </button>
                </Fragment>
              )
            })}
            {invalid.map(({ id, reason }) => <p key={id} data-agent-template-invalid={id} className="px-3 py-2 text-fw-small text-fw-warning">{t('agentCreation.templates.invalid', { id, reason })}</p>)}
            {canCopy ? <div className="mt-auto pt-2"><button type="button" data-agent-template-copy onClick={onCopyAgent} className="flex w-full items-center gap-3 rounded-fw-md px-3 py-2.5 text-left text-fw-control text-fw-text hover:bg-fw-hover"><Copy className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />{t('agentCreation.templates.copyAgent')}</button></div> : null}
          </div>
        )}
        {shown ? (
          <div className="flex min-w-0 flex-1 flex-col">
            <div ref={detailRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-4"><Detail template={shown} ready={ready} onOpenSection={onOpenSection} /></div>
            <footer className="flex justify-end border-t border-fw-border-muted px-5 py-3">{use}</footer>
          </div>
        ) : null}
      </div>
    </div>
  )
}
