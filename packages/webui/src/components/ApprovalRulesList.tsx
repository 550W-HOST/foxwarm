import { Fragment, useEffect, useRef, useState } from 'react'
import { ChevronDown, ShieldCheck } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { formatEventTime } from '../i18n/format'
import { useI18n } from '../i18n/react'
import type { RuleMatch, RuleSelection } from '../sessionApprovals'
import { RuleCondition } from './ApprovalRuleForm'
import { useConfirm } from './ConfirmDialog'
import EmptyState from './EmptyState'
import { SessionHashLink } from './chatShared'
import { StatusBadge } from './StatusBadge'

const inactiveLabels = {
  expired: 'approvals.rules.expired',
  sessionMissing: 'approvals.rules.sessionMissing',
  agentMissing: 'approvals.rules.agentMissing',
  triggerChanged: 'approvals.rules.triggerChanged',
  connectionChanged: 'approvals.rules.connectionChanged',
} as const

interface SavedRule {
  id: string
  anchor: { layer: string; id?: string; reason?: string }
  match: RuleMatch
  scope: RuleSelection['scope']
  agent: string
  session: string
  sessionExists: boolean
  sessionName?: string
  accountId?: string
  displayName?: string
  createdAt: number
  expiresAt?: number
  inactiveReason?: keyof typeof inactiveLabels
}

const path = `${API_BASE_PATH}/setup/authorization/approval-rules`

/** `target` is the rule a conversation linked to: shown with its source, or reported as gone. */
export default function ApprovalRulesList({ refreshRequest, target }: { refreshRequest: number; target: { id: string } | null }) {
  const { t, rich } = useI18n()
  const { confirm, dialog } = useConfirm()
  const [rules, setRules] = useState<SavedRule[] | null>(null)
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [limit, setLimit] = useState(50)
  useEffect(() => {
    const controller = new AbortController()
    setError(false)
    setRules(null)
    fetch(path, { signal: controller.signal })
      .then(response => response.ok ? response.json() : Promise.reject())
      .then(data => { if (!controller.signal.aborted) setRules(data.rules.reverse()) })
      .catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [refreshRequest, retry, target])
  const [missing, setMissing] = useState(false)
  const targetRow = useRef<HTMLTableRowElement>(null)
  const shownTarget = useRef<typeof target>(null)
  useEffect(() => {
    if (!target) setMissing(false)
    if (!rules || !target || shownTarget.current === target) return
    shownTarget.current = target
    const index = rules.findIndex(rule => rule.id === target.id)
    setMissing(index < 0)
    if (index < 0) return
    setLimit(value => Math.max(value, index + 1))
    setExpanded(target.id)
  }, [rules, target])
  useEffect(() => { if (target && expanded === target.id) targetRow.current?.scrollIntoView({ block: 'center' }) }, [expanded, target])
  if (error) return <div role="alert" className="flex flex-wrap items-center gap-2 text-fw-control text-fw-danger">
    {t('approvals.rules.loadFailed')}<button className="fw-button" onClick={() => setRetry(value => value + 1)}>{t('common.retry')}</button>
  </div>
  if (!rules) return <p role="status" className="text-fw-control text-fw-text-muted">{t('common.loading')}</p>
  const revoke = (rule: SavedRule) => confirm({
    title: t('approvals.rules.revokeTitle'),
    body: <RuleCondition match={rule.match} />,
    confirmLabel: t('approvals.rules.revokeAction'),
    onConfirm: async () => {
      const response = await fetch(`${path}/${encodeURIComponent(rule.id)}`, { method: 'DELETE' }).catch(() => null)
      if (!response?.ok && response?.status !== 404) throw new Error(t('approvals.rules.revokeFailed'))
      setRules(current => current?.filter(item => item.id !== rule.id) ?? null)
    },
  })
  return <div className="w-full max-w-5xl shrink-0 [container-type:inline-size]" data-approval-rules>
    {missing && <p role="status" data-rule-missing className="mb-3 text-fw-control text-fw-text-muted">{t('approvals.rules.missing')}</p>}
    {!rules.length ? <EmptyState icon={<ShieldCheck />} title={t('approvals.rules.empty')} description={t('approvals.rules.emptyHint')} /> : (
      <div className="overflow-hidden rounded-fw-md border border-fw-border bg-fw-surface">
        <table className="w-full table-fixed text-left text-fw-control text-fw-text" aria-label={t('approvals.rules.list')}>
          <thead className="bg-fw-surface-sunken text-fw-small text-fw-text-muted">
            <tr className="[&>th]:px-3 [&>th]:py-2 [&>th]:font-medium">
              <th>{t('approvals.rules.rule')}</th>
              <th className="w-[18%]">{t('approvals.rules.scope')}</th>
              <th className="w-40">{t('approvals.rules.duration')}</th>
              <th className="w-24">{t('approvals.rules.status')}</th>
              <th className="w-44" />
            </tr>
          </thead>
          <tbody className="divide-y divide-fw-border-muted">
            {rules.slice(0, limit).map(rule => {
              const { match, anchor, scope, agent, session, inactiveReason } = rule
              const open = expanded === rule.id
              const sessionScope = rich('approvals.rules.sessionScope', { session: rule.sessionExists ? <SessionHashLink sessionId={session} displayName={rule.sessionName} /> : session })
              const applies = scope === 'all' ? t('approvals.rules.all') : scope === 'session' ? sessionScope : t('approvals.rules.agentScope', { agent })
              const layer = anchor.layer === 'global' ? t('approvals.rules.global') : anchor.layer === 'connection' ? t(match.connection?.provider === 'github' ? 'approvals.rules.github' : 'approvals.rules.connection') : t('approvals.rule.agentLayer', { agent: anchor.layer.slice(6) })
              const trigger = anchor.id === 'defaultAction' ? t('approvals.rule.default') : anchor.id || t('approvals.rules.unnamed')
              const expired = inactiveReason === 'expired'
              return <Fragment key={rule.id}>
                <tr data-rule-row={rule.id} ref={rule.id === target?.id ? targetRow : undefined} className="hover:bg-fw-hover [&>td]:px-3 [&>td]:py-2">
                  <td className="text-fw-ui text-fw-text-strong"><RuleCondition match={match} compact={!open} /></td>
                  <td className="[overflow-wrap:anywhere]">{applies}</td>
                  <td className="tabular-nums">{rule.expiresAt ? formatEventTime(rule.expiresAt) : t('approvals.rules.always')}</td>
                  <td>
                    <StatusBadge tone={expired ? 'muted' : inactiveReason ? 'warning' : 'accent'}>
                      {expired ? t('approvals.rules.expired') : inactiveReason ? t('approvals.rules.inactive') : t('approvals.rules.active')}
                    </StatusBadge>
                  </td>
                  <td>
                    <div className="flex items-center justify-end gap-2">
                      <button type="button" className="fw-button fw-button-compact fw-button-ghost foxwarm-touch-target" data-rule-source aria-expanded={open} onClick={() => setExpanded(open ? null : rule.id)}>
                        {t('approvals.rules.source')}<ChevronDown aria-hidden="true" size={14} className={open ? 'rotate-180' : ''} />
                      </button>
                      <button type="button" className="fw-button fw-button-compact foxwarm-touch-target" data-rule-revoke onClick={() => void revoke(rule)}>{t('approvals.rules.revoke')}</button>
                    </div>
                  </td>
                </tr>
                {open && <tr className="bg-fw-surface-sunken text-fw-small text-fw-text-muted [overflow-wrap:anywhere]">
                  <td colSpan={5} className="space-y-1 px-3 py-2">
                    {inactiveReason && !expired && <p className="text-fw-warning">{t(inactiveLabels[inactiveReason])}</p>}
                    <p>{layer} · {match.connection?.provider === 'github' ? match.node : match.connection ? `${match.node} · ${t('approvals.cloudflareAccountId', { id: match.connection.accountId })}` : trigger}{anchor.reason && ` — ${anchor.reason}`}</p>
                    <p>{t('approvals.rules.added', { name: rule.displayName || rule.accountId || t('approvals.rules.admin'), time: formatEventTime(rule.createdAt) })} · {sessionScope}</p>
                  </td>
                </tr>}
              </Fragment>
            })}
          </tbody>
        </table>
        {rules.length > limit && <button type="button" className="fw-button fw-button-ghost m-2" onClick={() => setLimit(value => value + 50)}>{t('approvals.rules.more')}</button>}
      </div>
    )}
    {dialog}
  </div>
}
