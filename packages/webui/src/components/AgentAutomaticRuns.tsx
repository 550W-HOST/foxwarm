// The Agent inspector's Automatic runs: the timers, webhooks and chat channels that start work
// in the Agent's Sessions, from the same lists as their own Management sections.
import { useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { AlarmClock, ChevronDown, Pause, Play, RadioTower, Webhook } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { sessionAgent } from '../agentTransfers'
import { isAllowlistLayer } from '../agentPermissions'
import { openSessionAtSeq } from '../chatViewportState'
import { prefillComposer } from '../composerSubmissions'
import { draftInMain, sessionExists } from '../sessionDraft'
import { ManagementWebhooks } from '../management/offered'
import type { ManagementSection } from '../management/sections'
import { channelNames, type Adapter } from '../setupChannels'
import { formatTimerTime, lastTimerRun, orderTimers, timerAction, timerReachesAgent, timerSummary, type TimerRow } from '../systemTimers'
import { webhookDeliveryTitle, webhookOutcomeTone, webhookVerifyLabel, type WebhookRow } from '../systemWebhooks'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'
import type { AgentRegistryEntry } from './SystemAgents'
import SectionHeading from './SectionHeading'
import { SystemOutcomeBadge, useLiveSystemRows, useSystemRelativeTime } from './SystemShared'
import { RunBadge, scheduleText, updateTimer, useTimerList } from './SystemTimers'
import { OutcomeBadge } from './SystemWebhooks'

type AgentChannel = { channelId: string; type: string | null; running: boolean; chats: number }

export type AutomaticRunTarget = { section: ManagementSection; timerId?: string; webhookId?: string }

const link = 'foxwarm-touch-target font-medium text-fw-accent hover:underline'
const INITIAL_ROWS = 5
const MORE_ROWS = 20

/** The message a delivery became. `at` can be a moment later than the message it describes. */
async function findDelivery(sessionId: string, marker: Record<string, string>, at: number): Promise<number | undefined> {
  const query = new URLSearchParams({ ...marker, since: String(Math.floor(at) - 60_000) })
  const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history/delivery?${query}`).catch(() => null)
  return response?.ok ? (await response.json() as { seq: number | null }).seq ?? undefined : undefined
}

function Row({ icon: Icon, title, meta, last, action, attributes }: {
  icon: typeof Webhook; title: string; meta: ReactNode; last: ReactNode; action: ReactNode; attributes: Record<string, string>
}) {
  return (
    <li className="flex items-start gap-2.5 py-2.5" {...attributes}>
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-fw-control font-medium text-fw-text-strong" title={title}>{title}</p>
        <p className="mt-0.5 text-fw-small text-fw-text-muted">{meta}</p>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-fw-small text-fw-text-muted">{last}</p>
      </div>
      {action}
    </li>
  )
}

export default function AgentAutomaticRuns({ agent, onOpenSession, onOpen }: {
  agent: AgentRegistryEntry
  onOpenSession: (sessionId: string) => void
  onOpen: (target: AutomaticRunTarget) => void
}) {
  useI18n()
  const { timers, loaded, error, reload } = useTimerList()
  const webhooks = useContext(ManagementWebhooks)
  const now = useSystemRelativeTime()
  const loadChannels = useCallback(async () => {
    const response = await fetch(`${API_BASE_PATH}/agents/${encodeURIComponent(agent.id)}/channels`)
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`)
    return payload.channels as AgentChannel[]
  }, [agent.id])
  const channels = useLiveSystemRows(loadChannels, 'channels-changed')
  const [limit, setLimit] = useState(INITIAL_ROWS)
  const [busy, setBusy] = useState<string | null>(null)
  const [failure, setFailure] = useState('')
  const ownTimers = useMemo(() => orderTimers(timers.filter(timer => timerReachesAgent(timer, agent.id))), [timers, agent.id])
  const ownWebhooks = (webhooks?.rows || []).filter(webhook => sessionAgent(webhook.targetSessionId || webhook.session) === agent.id)

  // A deleted Session has nothing to show; the timer or webhook still tells what happened.
  const openMessage = async (sessionId: string, marker: Record<string, string> | null, at: number, source: AutomaticRunTarget) => {
    if (!await sessionExists(sessionId)) return onOpen(source)
    openSessionAtSeq(sessionId, marker ? await findDelivery(sessionId, marker, at) : undefined, onOpenSession)
  }
  const pause = async (timer: TimerRow) => {
    setBusy(timer.id); setFailure('')
    try { await updateTimer(timer, { paused: !timer.paused }); await reload() }
    catch (cause) { setFailure(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(null) }
  }
  // A timer is made by a Session that may use timers: this Agent's own main Session, or `main`
  // for an Agent without one or whose rules are an allowlist. This approximates the policy: other
  // rules can still refuse, and the Agent then says so in its reply.
  const create = async () => {
    const rules = agent.expandedRules ?? (Array.isArray(agent.rules) ? agent.rules : [])
    const own = agent.id !== 'main' && !agent.restricted && !isAllowlistLayer(rules) && await sessionExists(`${agent.id}/main`)
    if (!own) return draftInMain(agent.id === 'main' ? '/timer ' : t('systemAgents.runs.newFor', { agent: agent.id }), onOpenSession)
    prefillComposer(`${agent.id}/main`, '/timer ')
    onOpenSession(`${agent.id}/main`)
  }

  const timerRow = (timer: TimerRow) => {
    const run = lastTimerRun(timer)
    const conversation = run && timerAction(timer) === 'message' && run.outcome === 'delivered'
    return (
      <Row key={timer.id} attributes={{ 'data-agent-run-timer': timer.id }} icon={AlarmClock} title={timerSummary(timer)} meta={scheduleText(timer, now)}
        last={run ? <>
          <span>{t('systemAgents.runs.last', { time: formatTimerTime(run.at, Math.max(now, run.at + 1), timer.timeZone) })}</span><RunBadge run={run} />
          {conversation
            ? <button type="button" className={link} data-agent-run-open onClick={() => void openMessage(run.sessionId || timer.sessionId, { timerId: timer.id, firedAt: new Date(run.at).toISOString() }, run.at, { section: 'timers', timerId: timer.id })}>{t('systemAgents.runs.viewConversation')}</button>
            : <button type="button" className={link} data-agent-run-details onClick={() => onOpen({ section: 'timers', timerId: timer.id })}>{t(run.outcome === 'failed' ? 'systemAgents.runs.viewReason' : 'systemAgents.runs.viewResult')}</button>}
        </> : t('systemTimers.noRuns')}
        action={<button type="button" className="foxwarm-touch-target fw-button fw-button-compact shrink-0" data-agent-run-pause disabled={busy === timer.id} onClick={() => void pause(timer)}>
          {timer.paused ? <Play className="h-3.5 w-3.5" aria-hidden="true" /> : <Pause className="h-3.5 w-3.5" aria-hidden="true" />}{t(timer.paused ? 'systemTimers.inspector.resume' : 'systemTimers.inspector.pause')}
        </button>} />
    )
  }
  const webhookRow = (webhook: WebhookRow) => {
    const last = webhook.deliveries[0]
    const failed = last && webhookOutcomeTone(last.outcome) === 'danger'
    return (
      <Row key={webhook.id} attributes={{ 'data-agent-run-webhook': webhook.id }} icon={Webhook} title={webhook.id}
        meta={[webhookVerifyLabel(webhook), last && webhookDeliveryTitle(last)].filter(Boolean).join(' · ')}
        // Deliveries are kept in memory only, so an empty list says nothing about earlier ones.
        last={last ? <>
          <span>{t('systemAgents.runs.last', { time: formatTimerTime(last.at, Math.max(now, last.at + 1)) })}</span><OutcomeBadge delivery={last} />
          {last.outcome === 'delivered' && last.sessionId
            ? <button type="button" className={link} data-agent-run-open onClick={() => void openMessage(last.sessionId!, last.deliveryId ? { webhook: webhook.id, deliveryId: last.deliveryId } : null, last.at, { section: 'webhooks', webhookId: webhook.id })}>{t('systemAgents.runs.viewConversation')}</button>
            : <button type="button" className={link} data-agent-run-details onClick={() => onOpen({ section: 'webhooks', webhookId: webhook.id })}>{t(failed ? 'systemAgents.runs.viewReason' : 'systemAgents.runs.viewResult')}</button>}
        </> : t('systemAgents.runs.webhookQuiet')}
        action={<button type="button" className={`${link} shrink-0 text-fw-small`} onClick={() => onOpen({ section: 'webhooks', webhookId: webhook.id })}>{t('systemAgents.runs.manage')}</button>} />
    )
  }
  const channelRow = (channel: AgentChannel) => (
    <Row key={channel.channelId} attributes={{ 'data-agent-run-channel': channel.channelId }} icon={RadioTower}
      title={channel.type && channel.type in channelNames ? t(channelNames[channel.type as Adapter]) : channel.channelId}
      meta={t('systemAgents.runs.chats', { count: channel.chats })}
      last={<SystemOutcomeBadge tone={channel.running ? 'success' : 'warning'}>{t(channel.running ? 'systemAgents.runs.channelRunning' : 'systemAgents.runs.channelStopped')}</SystemOutcomeBadge>}
      action={<button type="button" className={`${link} shrink-0 text-fw-small`} onClick={() => onOpen({ section: 'channels' })}>{t('systemAgents.runs.manage')}</button>} />
  )
  const rows = [...ownTimers.map(timerRow), ...ownWebhooks.map(webhookRow), ...channels.rows.map(channelRow)]
  const loadError = error || webhooks?.error || channels.error
  const ready = loaded && (!webhooks || webhooks.loaded) && channels.loaded
  const retry = () => { void reload(); void webhooks?.reload(); void channels.reload() }
  return (
    <section data-agent-runs>
      <SectionHeading level="inspector" title={t('systemAgents.runs.title')}
        action={<button type="button" className={`${link} text-fw-small`} data-agent-runs-new onClick={() => void create()}>{t('systemTimers.new')}</button>} />
      {loadError || failure ? <p role="alert" className="mt-1.5 text-fw-small text-fw-danger">{failure || t('systemAgents.runs.loadFailed', { error: loadError! })}{failure ? null : <> <button type="button" className={link} data-agent-runs-retry onClick={retry}>{t('common.retry')}</button></>}</p> : null}
      {rows.length ? <ul className="mt-1 divide-y divide-fw-border-muted">{rows.slice(0, limit)}</ul>
        : ready && !loadError ? <p className="mt-1.5 text-fw-small text-fw-text-muted">{t('systemAgents.runs.empty')}</p> : null}
      {rows.length > limit ? (
        <button type="button" data-agent-runs-more onClick={() => setLimit(limit + MORE_ROWS)} className="foxwarm-touch-target flex items-center gap-1.5 py-2 text-fw-small text-fw-text-muted hover:text-fw-text">
          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />{t('sessionList.showMore', { count: Math.min(MORE_ROWS, rows.length - limit) })}
        </button>
      ) : null}
    </section>
  )
}
