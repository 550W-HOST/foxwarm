import { SystemSplit, useSystemSplit } from './SystemSplit'
import {
  SYSTEM_INSPECTOR_HEADING_CLASS, SYSTEM_INSPECTOR_SECTION_CLASS, SystemInspectorField, SystemOutcomeBadge,
  useSystemRelativeTime,
} from './SystemShared'
import { useContext, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Check, ChevronRight, Code2, Copy, ExternalLink, MessageSquare, Webhook } from 'lucide-react'
import { ManagementWebhooks, webhookRequest } from '../management/offered'
import { formatTimerTime } from '../systemTimers'
import {
  WEBHOOK_OUTCOME_LABELS, isLocalWebhookUrl, orderWebhooks, webhookActionLabel, webhookDeliveryTitle, webhookNeedsAttention,
  webhookOutcomeTone, webhookVerifyLabel, type WebhookDelivery, type WebhookRow,
} from '../systemWebhooks'
import FileViewerDialog from './FileViewerDialog'
import { copyTextToClipboard } from './chatShared'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'

// Deliveries are always in the past; the minute clock can lag a fresh one.
const formatPast = (at: number, now: number) => formatTimerTime(at, Math.max(now, at + 1))

export const OutcomeBadge = ({ delivery }: { delivery?: WebhookDelivery }) => delivery
  ? <SystemOutcomeBadge tone={webhookOutcomeTone(delivery.outcome)} title={delivery.error}>{WEBHOOK_OUTCOME_LABELS[delivery.outcome] ? t(WEBHOOK_OUTCOME_LABELS[delivery.outcome]) : delivery.outcome}</SystemOutcomeBadge>
  : <SystemOutcomeBadge tone="muted">{t('systemWebhooks.noDeliveries')}</SystemOutcomeBadge>

const ActionIcon = ({ webhook }: { webhook: WebhookRow }) => webhook.action === 'toolscript'
  ? <Code2 aria-label="ToolScript" className="h-4 w-4 shrink-0 text-fw-special" />
  : <MessageSquare aria-label={t('systemTimers.action.message')} className="h-4 w-4 shrink-0 text-fw-accent" />

function WebhookRowCard({ webhook, selected, now, onSelect }: { webhook: WebhookRow; selected: boolean; now: number; onSelect: () => void }) {
  useI18n()
  const last = webhook.deliveries[0]
  return (
    <button type="button" onClick={onSelect} data-system-webhook-id={webhook.id} data-system-webhook-selected={selected || undefined}
      className={`w-full rounded-xl border px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring ${selected ? 'border-fw-accent-border bg-fw-accent-surface' : 'border-fw-border bg-fw-surface hover:bg-fw-hover'}`}>
      <div className="flex min-w-0 items-center gap-2">
        <ActionIcon webhook={webhook} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-fw-text-strong">{webhook.id}</span>
        {webhook.targetSessionId ? <OutcomeBadge delivery={last} /> : <SystemOutcomeBadge tone="danger">{t('systemWebhooks.sessionUnavailable')}</SystemOutcomeBadge>}
      </div>
      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pl-6 text-xs text-fw-text-muted">
        <span className="min-w-0 truncate">{webhookVerifyLabel(webhook)}</span>
        <span className="min-w-0 truncate">→ {webhook.targetSessionId || webhook.session}</span>
        {last ? <span className="min-w-0 truncate">{formatPast(last.at, now)}</span> : null}
      </div>
    </button>
  )
}

function CopyAddress({ url }: { url: string }) {
  useI18n()
  const [copied, setCopied] = useState(false)
  useEffect(() => setCopied(false), [url])
  return (
    <span className="flex min-w-0 items-start gap-1">
      <span className="min-w-0 break-all font-mono" data-system-webhook-url>{url}</span>
      <button type="button" aria-label={t('systemWebhooks.copyAddress')} data-tooltip onClick={() => { void copyTextToClipboard(url).then(() => setCopied(true)) }}
        className="shrink-0 rounded p-0.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text">
        {copied ? <Check className="h-3 w-3 text-fw-success" /> : <Copy className="h-3 w-3" />}
      </button>
    </span>
  )
}

function WebhookInspector({ webhook, now, onInspectSession, onOpenSession }: {
  webhook: WebhookRow | null
  now: number
  onInspectSession: (sessionId: string) => void
  onOpenSession: (sessionId: string) => void
}) {
  const { rich } = useI18n()
  const [run, setRun] = useState<{ runId: string; text: string; loading: boolean } | null>(null)
  if (!webhook) {
    return (
      <aside className="rounded-xl border border-dashed border-fw-border-strong bg-fw-surface/60 p-6 text-center">
        <Webhook className="mx-auto h-6 w-6 text-fw-text" />
        <h3 className="mt-3 text-sm font-semibold text-fw-text-strong">{t('systemWebhooks.inspector.emptyTitle')}</h3>
        <p className="mt-1 text-xs leading-5 text-fw-text-muted">{t('systemWebhooks.inspector.emptyText')}</p>
      </aside>
    )
  }
  const openRun = async (runId: string) => {
    setRun({ runId, text: '', loading: true })
    try {
      const payload = await webhookRequest<{ run: unknown }>(`/webhooks/${encodeURIComponent(webhook.id)}/runs/${encodeURIComponent(runId)}`)
      setRun(current => current?.runId === runId ? { runId, text: JSON.stringify(payload.run, null, 2), loading: false } : current)
    } catch (cause) {
      setRun(current => current?.runId === runId ? { runId, text: JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause) }, null, 2), loading: false } : current)
    }
  }
  const target = webhook.targetSessionId
  return (
    <aside className="min-w-0 rounded-xl border border-fw-border bg-fw-surface p-4" data-system-webhook-inspector={webhook.id}>
      <div className="flex items-start gap-2">
        <ActionIcon webhook={webhook} />
        <h2 className="min-w-0 flex-1 break-words text-sm font-semibold text-fw-text-strong">{webhook.id}</h2>
      </div>

      <section className={SYSTEM_INSPECTOR_SECTION_CLASS}>
        <h3 className={SYSTEM_INSPECTOR_HEADING_CLASS}>{t('systemWebhooks.inspector.address')}</h3>
        <dl className="mt-1">
          <SystemInspectorField label={t('systemWebhooks.field.url')}><CopyAddress url={webhook.url} /></SystemInspectorField>
          <SystemInspectorField label={t('systemWebhooks.field.verification')}>{webhookVerifyLabel(webhook)}</SystemInspectorField>
          {webhook.verify === 'github' ? <SystemInspectorField label={t('systemWebhooks.field.events')}>{webhook.events.length ? webhook.events.join(', ') : t('systemWebhooks.field.allEvents')}</SystemInspectorField> : null}
        </dl>
        {isLocalWebhookUrl(webhook.url) ? (
          <p className="mt-2 text-xs leading-5 text-fw-text-muted" data-system-webhook-local>{rich('systemWebhooks.inspector.localUrl', { key: <code className="font-mono">url</code> })}</p>
        ) : null}
      </section>

      <section className={SYSTEM_INSPECTOR_SECTION_CLASS}>
        <h3 className={SYSTEM_INSPECTOR_HEADING_CLASS}>{t('systemWebhooks.inspector.delivery')}</h3>
        <dl className="mt-1">
          <SystemInspectorField label={t('systemWebhooks.field.session')}>
            {target ? (
              <span className="flex min-w-0 items-center gap-1">
                <button type="button" onClick={() => onInspectSession(target)} className="min-w-0 truncate text-left text-fw-accent hover:underline" data-system-webhook-target={target}>{target}</button>
                <button type="button" aria-label={t('systemWebhooks.inspector.openTarget')} data-tooltip={t('system.sessions.open')} onClick={() => onOpenSession(target)} className="rounded p-0.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text"><ExternalLink className="h-3 w-3" /></button>
              </span>
            ) : (
              <span className="flex items-start gap-1 text-fw-danger" data-system-webhook-target-missing>
                <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                <span>{rich('systemWebhooks.inspector.targetMissing', { session: <span className="font-mono">{webhook.session}</span> })}</span>
              </span>
            )}
          </SystemInspectorField>
          <SystemInspectorField label={t('systemTimers.field.action')}>{webhookActionLabel(webhook)}</SystemInspectorField>
          {webhook.script ? <>
            {webhook.script.filePath ? <SystemInspectorField label={t('systemTimers.field.scriptFile')} mono>{webhook.script.filePath}</SystemInspectorField> : null}
            <SystemInspectorField label={t('systemTimers.field.sourceNode')}>{webhook.script.code !== undefined ? t('systemTimers.field.inline') : webhook.script.node || t('systemWebhooks.field.sessionNode')}</SystemInspectorField>
            <SystemInspectorField label={t('systemTimers.field.timeout')}>{t('format.duration.seconds', { seconds: webhook.script.timeoutSecs ?? 30 })}</SystemInspectorField>
            {webhook.script.code !== undefined ? <SystemInspectorField label={t('systemTimers.field.code')}><pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-fw-surface-sunken p-2 font-mono text-[11px]">{webhook.script.code}</pre></SystemInspectorField> : null}
            {webhook.pending ? <SystemInspectorField label={t('systemWebhooks.field.waiting')}>{t('systemWebhooks.field.deliveries', { count: webhook.pending })}</SystemInspectorField> : null}
          </> : null}
          {webhook.refused ? (
            <SystemInspectorField label={t('systemWebhooks.field.refused')}>
              <span className="text-fw-warning" data-system-webhook-refused>{webhook.lastRefusedAt ? t('systemWebhooks.field.refusedCountLast', { count: webhook.refused, last: formatPast(webhook.lastRefusedAt, now) }) : t('systemWebhooks.field.refusedCount', { count: webhook.refused })}</span>
            </SystemInspectorField>
          ) : null}
          {webhook.unauthorized ? (
            <SystemInspectorField label={t('systemWebhooks.field.notVerified')}>{webhook.lastUnauthorizedAt ? t('systemWebhooks.field.unauthorizedLast', { count: webhook.unauthorized, last: formatPast(webhook.lastUnauthorizedAt, now) }) : t('systemWebhooks.field.unauthorized', { count: webhook.unauthorized })}</SystemInspectorField>
          ) : null}
        </dl>
      </section>

      <section className={SYSTEM_INSPECTOR_SECTION_CLASS}>
        <h3 className={SYSTEM_INSPECTOR_HEADING_CLASS}>{t('systemWebhooks.inspector.recent')}</h3>
        {webhook.deliveries.length ? (
          <ol className="mt-2 space-y-1.5" data-system-webhook-deliveries>
            {webhook.deliveries.map((delivery, index) => (
              <li key={`${delivery.at}-${index}`} className="rounded-lg border border-fw-border-muted px-2.5 py-1.5 text-xs" data-system-webhook-delivery={delivery.outcome}>
                <div className="flex min-w-0 items-center gap-2">
                  <OutcomeBadge delivery={delivery} />
                  <span className="min-w-0 flex-1 truncate text-fw-text-strong">{webhookDeliveryTitle(delivery)}</span>
                  <span className="shrink-0 text-fw-text-muted">{formatPast(delivery.at, now)}</span>
                </div>
                {delivery.deliveryId || delivery.runId ? (
                  <div className="mt-0.5 flex min-w-0 items-center gap-2 font-mono text-[11px] text-fw-text-muted">
                    {delivery.deliveryId ? <span className="min-w-0 truncate" title={t('systemWebhooks.inspector.deliveryId')}>{delivery.deliveryId}</span> : null}
                    {delivery.runId ? <button type="button" onClick={() => { void openRun(delivery.runId!) }} className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-fw-accent hover:underline" data-system-webhook-run={delivery.runId}>{delivery.runId}<ChevronRight className="h-3 w-3" /></button> : null}
                  </div>
                ) : null}
                {delivery.payloadOmitted ? <p className="mt-1 text-fw-text-muted" data-system-webhook-omitted>{t('systemWebhooks.inspector.payloadOmitted')}</p> : null}
                {delivery.error ? <p className="mt-1 break-words text-fw-danger">{delivery.error}</p> : null}
              </li>
            ))}
          </ol>
        ) : <p className="mt-2 text-xs text-fw-text-muted">{t('systemWebhooks.inspector.nothing')}</p>}
      </section>
      {run ? <FileViewerDialog title={t('systemTimers.inspector.scriptRun', { run: run.runId })} content={{ kind: 'text', text: run.text, language: 'json', loading: run.loading }} onClose={() => setRun(null)} /> : null}
    </aside>
  )
}

export default function SystemWebhooks({ phone, request, onRequestShown, onInspectSession, onOpenSession }: {
  phone: boolean
  /** A new value opens this webhook's details. */
  request?: { id: string } | null
  onRequestShown?: () => void
  onInspectSession: (sessionId: string) => void
  onOpenSession: (sessionId: string) => void
}) {
  const { rich } = useI18n()
  const { rows: webhooks, loaded, error, reload } = useContext(ManagementWebhooks)!
  const split = useSystemSplit(phone)
  const now = useSystemRelativeTime()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // The requested webhook is no longer configured.
  const [gone, setGone] = useState(false)
  const ordered = useMemo(() => orderWebhooks(webhooks), [webhooks])
  useEffect(() => {
    if (!loaded) return
    if (selectedId && ordered.some(webhook => webhook.id === selectedId)) return
    setSelectedId(ordered[0]?.id || null)
  }, [ordered, selectedId, loaded])
  // After the default selection, which would otherwise replace it once the list loads.
  useEffect(() => {
    if (!request || !loaded) return
    const found = webhooks.some(webhook => webhook.id === request.id)
    setGone(!found && !error)
    if (found) { setSelectedId(request.id); split.open() }
    onRequestShown?.()
  }, [request, loaded])
  const selected = webhooks.find(webhook => webhook.id === selectedId) || null
  const attention = webhooks.filter(webhookNeedsAttention).length
  return (
    <div className={split.narrow ? '' : 'h-full'} data-system-webhooks>
      <SystemSplit split={split} name="webhooks" backLabel={t('system.section.webhooks')} detailWidth="minmax(340px,400px)"
        toolbar={<div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 px-1">
            <p className="text-xs text-fw-text-muted">{t('systemWebhooks.intro')}</p>
            <div className="text-xs text-fw-text-muted" data-system-summary="webhooks">
              {rich('systemWebhooks.summary', {
                webhooks: rich('systemWebhooks.summary.webhooks', { count: webhooks.length, value: <strong className="font-semibold tabular-nums text-fw-text-strong">{webhooks.length}</strong> }),
                attention: rich('systemWebhooks.summary.attention', { count: attention, value: <strong className="font-semibold tabular-nums text-fw-text-strong">{attention}</strong> }),
              })}
            </div>
          </div>
          {error ? <div className="flex items-center justify-between gap-3 rounded-xl border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger"><span>{error}</span><button type="button" onClick={() => { void reload() }} className="font-medium underline">{t('systemTimers.retry')}</button></div> : null}
          {gone ? <p role="status" data-system-gone className="rounded-fw-md border border-fw-border bg-fw-surface-subtle px-3 py-2 text-fw-control text-fw-text-muted">{t('systemWebhooks.gone')}</p> : null}
        </div>}
        list={<div className="space-y-2" data-system-webhook-list>
          {ordered.map(webhook => <WebhookRowCard key={webhook.id} webhook={webhook} selected={!split.narrow && webhook.id === selectedId} now={now} onSelect={() => { setGone(false); setSelectedId(webhook.id); split.open() }} />)}
          {loaded && !error && ordered.length === 0 ? (
            <div className="rounded-xl border border-dashed border-fw-border-strong px-6 py-10 text-center text-sm text-fw-text-muted">
              {rich('systemWebhooks.empty', { surface: <code className="font-mono">webhook</code> })}
            </div>
          ) : null}
        </div>}
        detail={<WebhookInspector key={selected?.id || ''} webhook={selected} now={now} onInspectSession={onInspectSession} onOpenSession={onOpenSession} />}
      />
    </div>
  )
}
