import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { formatEventTime } from '../i18n/format'
import { useI18n } from '../i18n/react'
import type { RuleMatch, RuleSelection } from '../sessionApprovals'
import { RuleCondition } from './ApprovalRuleForm'
import { useConfirm } from './ConfirmDialog'
import EmptyState from './EmptyState'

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
  approvalId: string
  accountId?: string
  displayName?: string
  createdAt: number
  expiresAt?: number
  inactiveReason?: keyof typeof inactiveLabels
}

const path = `${API_BASE_PATH}/setup/authorization/approval-rules`

export default function ApprovalRulesList({ refreshRequest }: { refreshRequest: number }) {
  const { t } = useI18n()
  const { confirm, dialog } = useConfirm()
  const [rules, setRules] = useState<SavedRule[] | null>(null)
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setError(false)
    setRules(null)
    fetch(path, { signal: controller.signal })
      .then(response => response.ok ? response.json() : Promise.reject())
      .then(data => { if (!controller.signal.aborted) setRules(data.rules.reverse()) })
      .catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [refreshRequest, retry])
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
  return <div className="w-full max-w-5xl" data-approval-rules>
    {!rules.length && <EmptyState icon={<ShieldCheck />} title={t('approvals.rules.empty')} description={t('approvals.rules.emptyHint')} />}
    <ul className="divide-y divide-fw-border">
      {rules.map(rule => {
        const { match, anchor, scope, agent, session } = rule
        const applies = scope === 'all' ? t('approvals.rules.all') : scope === 'session' ? t('approvals.rules.sessionScope', { session }) : t('approvals.rules.agentScope', { agent })
        const layer = anchor.layer === 'global' ? t('approvals.rules.global') : anchor.layer === 'connection' ? t('approvals.rules.connection') : t('approvals.rule.agentLayer', { agent: anchor.layer.slice(6) })
        const trigger = anchor.id === 'defaultAction' ? t('approvals.rule.default') : anchor.id || t('approvals.rules.unnamed')
        return <li key={rule.id} className="flex min-w-0 items-start gap-2 py-3 text-fw-control text-fw-text first:pt-0">
          <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
            <RuleCondition match={match} />
            {match.connection && <p className="text-fw-small text-fw-text-muted">{match.node} · {t('approvals.cloudflareAccountId', { id: match.connection.accountId })}</p>}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-fw-small text-fw-text-muted">
              <span>{applies}</span>
              <span>{rule.expiresAt ? t('approvals.rules.expires', { time: formatEventTime(rule.expiresAt) }) : t('approvals.rules.always')}</span>
              {rule.inactiveReason && <span className="text-fw-warning">{t(inactiveLabels[rule.inactiveReason])}</span>}
            </div>
            <details className="text-fw-small text-fw-text-muted">
              <summary className="cursor-pointer hover:text-fw-text">{t('approvals.rules.source')} · {layer}{!match.connection && ` · ${trigger}`}</summary>
              {anchor.reason && <p>{anchor.reason}</p>}
              <p>{t('approvals.rules.added', { name: rule.displayName || rule.accountId || t('approvals.rules.admin'), time: formatEventTime(rule.createdAt) })}</p>
              <p className="font-mono">{session} · {rule.approvalId}</p>
            </details>
          </div>
          <button type="button" className="fw-button fw-button-compact foxwarm-touch-target shrink-0" data-rule-revoke onClick={() => void revoke(rule)}>{t('approvals.rules.revoke')}</button>
        </li>
      })}
    </ul>
    {dialog}
  </div>
}
