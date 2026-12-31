import { createContext, useContext } from 'react'
import { ShieldAlert, ShieldCheck, ShieldX } from 'lucide-react'
import { describeApprovalOutcome, type ToolApprovalMeta, type ToolApprovalRecord } from '../sessionApprovals'
import { useI18n } from '../i18n/react'

/** Opens Management › Tool authorization on one approval rule; null where that page can't be opened. */
export const ApprovalRuleLinkContext = createContext<((ruleId: string) => void) | null>(null)

/** Compact approval state on a tool call in the timeline. */
export function ToolApprovalNotice({ approval, onReview }: {
  approval: ToolApprovalMeta | ToolApprovalRecord
  onReview?: () => void
}) {
  const { t } = useI18n()
  const openRule = useContext(ApprovalRuleLinkContext)
  const pending = approval.status === 'pending'
  const Icon = pending ? ShieldAlert : approval.status === 'approved' ? ShieldCheck : ShieldX
  const tone = pending ? 'text-fw-warning' : approval.status === 'approved' ? 'text-fw-text-muted' : 'text-fw-danger'
  const ruleId = 'ruleId' in approval && approval.status === 'approved' ? approval.ruleId : undefined
  const outcome = describeApprovalOutcome(approval)
  return (
    <div data-tool-approval={approval.status} className="flex min-w-0 items-center gap-1.5 font-sans text-xs text-fw-text-muted" onClick={event => event.stopPropagation()}>
      <Icon size={13} aria-hidden="true" className={`shrink-0 ${tone}`} />
      {ruleId && openRule
        ? <button type="button" data-approval-rule-link={ruleId} onClick={() => openRule(ruleId)} className="shrink-0 underline decoration-dotted underline-offset-2 hover:text-fw-accent">{outcome}</button>
        : <span className={`shrink-0 ${pending ? 'font-medium text-fw-warning' : ''}`}>{outcome}</span>}
      {approval.note && <span aria-hidden="true" className="shrink-0">·</span>}
      {approval.note && <span className="min-w-0 truncate" title={approval.note}>{approval.note}</span>}
      {pending && onReview && (
        <button type="button" data-tool-approval-review onClick={onReview} className="ml-1 shrink-0 rounded px-1.5 py-0.5 text-fw-text hover:bg-fw-hover hover:underline">{t('approvals.review')}</button>
      )}
    </div>
  )
}
