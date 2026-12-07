import type { ReactNode } from 'react'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'
import type { ProposalKind, ProposalStatus, ReviewRun } from '../proposals'

export const PROPOSAL_STATUSES = ['open', 'accepted', 'rejected', 'stale'] as const

export const proposalStatusLabel = (status: ProposalStatus | string) =>
  status === 'open' ? t('proposals.status.open')
    : status === 'accepted' ? t('proposals.status.accepted')
      : status === 'rejected' ? t('proposals.status.rejected')
        : t('proposals.status.stale')

export const proposalKindLabel = (kind: ProposalKind | string) =>
  kind === 'memory' ? t('proposals.kind.memory') : kind === 'skill' ? t('proposals.kind.skill') : t('proposals.kind.note')

export const runStatusLabel = (status: ReviewRun['status']) =>
  status === 'running' ? t('proposals.run.running')
    : status === 'done' ? t('proposals.run.done')
      : status === 'partial' ? t('proposals.run.partial')
        : status === 'cancelled' ? t('proposals.run.cancelled')
          : t('proposals.run.failed')

export const runKindLabel = (kind: ReviewRun['kind']) =>
  kind === 'facts' ? t('proposals.source.facts') : t('proposals.source.review')

export function ProposalChip({ tone, children }: { tone?: string; children: ReactNode }) {
  return <span className="proposals-chip" data-tone={tone}>{children}</span>
}

/** Who decided: the administrator, a Session, or a person on a channel. */
export function useDecidedBy() {
  useI18n()
  return (decidedBy?: string | null) => {
    if (!decidedBy) return t('proposals.decidedBy.unknown')
    if (decidedBy.startsWith('session:')) return decidedBy.slice('session:'.length)
    if (decidedBy.startsWith('webui:')) return t('proposals.decidedBy.administrator')
    return decidedBy
  }
}
