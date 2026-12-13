import { useI18n } from '../i18n/react'

/** The open proposal count beside the Proposals navigation entry. */
export function ProposalCount({ count }: { count: number }) {
  const { t } = useI18n()
  if (count <= 0) return null
  const label = t('sidebar.nav.proposalsOpen', { count })
  return (
    <span data-proposal-count={count} title={label} className="shrink-0 rounded-full bg-fw-accent-surface px-1.5 text-[11px] font-medium leading-4 tabular-nums text-fw-accent">
      <span aria-hidden="true">{count}</span>
      <span className="sr-only">{label}</span>
    </span>
  )
}
