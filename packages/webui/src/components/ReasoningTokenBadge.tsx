import { Brain } from 'lucide-react'
import type { ReasoningBadgeInfo } from './reasoningParts'
import { useI18n } from '../i18n/react'

export function ReasoningTokenLabel({ reasoningTokens, title }: { reasoningTokens?: number; title?: string }) {
  const { t } = useI18n()
  const label = reasoningTokens === undefined ? t('timeline.group.reasoning') : t('timeline.reasoning.badge', { count: reasoningTokens })
  return <span role="img" className="inline-flex items-center gap-1 whitespace-nowrap font-mono text-[10px] tabular-nums text-fw-text-muted" title={title ?? label} aria-label={label}>
    <Brain aria-hidden="true" size={11} />
    {reasoningTokens !== undefined && <span data-reasoning-tokens>{t('timeline.reasoning.tokens', { count: reasoningTokens })}</span>}
  </span>
}

export default function ReasoningTokenBadge({ badges }: { badges?: readonly ReasoningBadgeInfo[] }) {
  if (!badges?.length) return null
  let reasoningTokens: number | undefined
  for (const badge of badges) {
    if (badge.reasoningTokens !== undefined) reasoningTokens = (reasoningTokens ?? 0) + badge.reasoningTokens
  }
  return <span data-reasoning-handoff className="inline-flex shrink-0 items-center justify-end">
    <ReasoningTokenLabel reasoningTokens={reasoningTokens} />
  </span>
}
