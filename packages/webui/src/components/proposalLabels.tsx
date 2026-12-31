import type { ReactNode } from 'react'
import { formatCount, t } from '../i18n'
import { useI18n } from '../i18n/react'
import type { ProposalStatus, ReviewRun } from '../proposals'

export const PROPOSAL_STATUSES = ['open', 'accepted', 'rejected', 'stale'] as const

// A code span as Markdown writes it: a run of backticks, its content, and a closing run of the same
// length that isn't part of a longer run.
const CODE_SPAN = /(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g

/** Proposal text (a rule or reason) with its Markdown code spans shown as inline code; the rest stays plain. */
export function ProposalText({ text }: { text: string }) {
  const parts: ReactNode[] = []
  let last = 0
  for (const match of text.matchAll(CODE_SPAN)) {
    const start = match.index ?? 0
    if (start > last) parts.push(text.slice(last, start))
    let code = match[2]
    // As in CommonMark, one space on both sides is padding around a code span, not content.
    if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1)
    parts.push(<code key={start} className="proposals-inline-code">{code}</code>)
    last = start + match[0].length
  }
  if (last === 0) return <>{text}</>
  if (last < text.length) parts.push(text.slice(last))
  return <>{parts}</>
}

export const proposalStatusLabel = (status: ProposalStatus | string) =>
  status === 'open' ? t('proposals.status.open')
    : status === 'accepted' ? t('proposals.status.accepted')
      : status === 'rejected' ? t('proposals.status.rejected')
        : t('proposals.status.stale')

/** Where accepting a note leads: to this Session, or to one still to be chosen. */
export const noteHint = (session?: string | null) =>
  session ? t('proposals.notes.hint', { session }) : t('proposals.notes.hintChoose')

/** What a title needs of a proposal; a model's unchecked answer has the same fields. */
export type ProposalSubject = {
  kind: string
  target: { file?: string; skill?: string; path?: string; about?: string; component?: string }
  edits?: { oldText?: string; newText?: string }[]
  creates?: boolean
}

function proposalAction({ kind, target, edits = [], creates }: ProposalSubject) {
  if (kind === 'memory') {
    const adds = edits.length > 0 && edits.every(edit => !!edit.oldText && !!edit.newText?.includes(edit.oldText))
    return adds ? t('proposals.act.memoryAdd') : t('proposals.act.memoryEdit')
  }
  if (kind === 'skill') {
    if (!creates) return t('proposals.act.skillEdit')
    return (target.path || 'SKILL.md') === 'SKILL.md' ? t('proposals.act.skillNew') : t('proposals.act.skillAddFile')
  }
  return target.file ? t('proposals.act.projectFile') : target.component ? t('proposals.act.foxwarm') : t('proposals.act.other')
}

function proposalObject({ kind, target }: ProposalSubject) {
  if (kind === 'skill') return target.path && target.path !== 'SKILL.md' ? `${target.skill}/${target.path}` : target.skill
  return target.file || target.component || target.about
}

/** What accepting does and to what: `Add to memory · user.md`. */
export function ProposalTitle({ proposal }: { proposal: ProposalSubject }) {
  useI18n()
  return <><span>{proposalAction(proposal)}</span> · <span className="proposals-object">{proposalObject(proposal)}</span></>
}

export const proposalBasisLabel = (basis?: string | null) =>
  basis === 'repeated' ? t('proposals.basis.repeated')
    : basis === 'stated' ? t('proposals.basis.stated')
      : basis === 'wrong' ? t('proposals.basis.wrong')
        : null

export const runStatusLabel = (status: ReviewRun['status']) =>
  status === 'running' ? t('proposals.run.running')
    : status === 'done' ? t('proposals.run.done')
      : status === 'partial' ? t('proposals.run.partial')
        : status === 'cancelled' ? t('proposals.run.cancelled')
          : t('proposals.run.failed')

export const runKindLabel = (kind: ReviewRun['kind']) =>
  kind === 'facts' ? t('proposals.source.facts') : t('proposals.source.review')

const reviewReasonKeys = {
  limit: 'proposals.run.reason.limit',
  interrupted: 'proposals.run.reason.interrupted',
  noAnswer: 'proposals.run.reason.noAnswer',
  invalidFormat: 'proposals.run.reason.invalidFormat',
  invalidAnswer: 'proposals.run.reason.invalidAnswer',
  missingDecisions: 'proposals.run.reason.missingDecisions',
  failed: 'proposals.run.reason.failed',
} as const

/** A run's localized outcome details, or null for a record without a structured outcome. */
export function reviewOutcomeDetail(run: ReviewRun, includeStatus = false): string | null {
  const { outcome } = run
  if (!outcome?.reason) return null
  if (outcome.reason === 'noFacts') return t('proposals.run.reason.noFacts')
  if (run.kind === 'review' && run.status === 'done' && !run.proposals && !outcome.matched) return t('proposals.review.none')
  const reason = reviewReasonKeys[outcome.reason as keyof typeof reviewReasonKeys]
  const parts = includeStatus ? [runStatusLabel(run.status)] : []
  if (reason) parts.push(t(reason))
  if (outcome.reason === 'failed' && outcome.diagnostic) parts.push(outcome.diagnostic)
  if (typeof outcome.reviewed === 'number') parts.push(t('proposals.run.reviewed', { count: outcome.reviewed, value: formatCount(outcome.reviewed) }))
  if (typeof outcome.pending === 'number') parts.push(t('proposals.run.pending', { count: outcome.pending, value: formatCount(outcome.pending) }))
  if (run.proposals > 0) parts.push(t('proposals.run.new', { count: run.proposals }))
  if (outcome.matched > 0) parts.push(t('proposals.run.matched', { count: outcome.matched }))
  return parts.join(' · ')
}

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
