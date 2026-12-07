import { Brain } from 'lucide-react'
import type { ReasoningBadgeInfo } from './reasoningParts'
import { useI18n } from '../i18n/react'

export default function ReasoningTokenBadge({ badges }: { badges?: readonly ReasoningBadgeInfo[] }) {
  const { t } = useI18n()
  if (!badges?.length) return null
  let reasoningTokens: number | undefined
  for (const badge of badges) {
    if (badge.reasoningTokens !== undefined) reasoningTokens = (reasoningTokens ?? 0) + badge.reasoningTokens
  }
  const label = reasoningTokens === undefined ? t('timeline.group.reasoning') : t('timeline.reasoning.badge', { count: reasoningTokens })
  return <span data-reasoning-handoff className="inline-flex shrink-0 items-center justify-end text-fw-text-muted">
    <span role="img" className="inline-flex items-center gap-1 whitespace-nowrap font-mono text-[10px] tabular-nums" title={label} aria-label={label}>
      <Brain aria-hidden="true" size={11} />
      {reasoningTokens !== undefined && <span data-reasoning-tokens>{t('timeline.reasoning.tokens', { count: reasoningTokens })}</span>}
    </span>
  </span>
}
