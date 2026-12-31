import { t } from '../i18n/core'
import type { SecretUsage } from '../setupModels'

const usageKinds = { provider: 'secrets.usage.provider', channel: 'secrets.usage.channel', mcp: 'secrets.usage.mcp', setting: 'secrets.usage.setting' } as const

/** Where a secret is referenced, as one readable list. */
export const secretUsageText = (usages: readonly SecretUsage[]) => usages
  .map(usage => usage.kind in usageKinds ? t(usageKinds[usage.kind as keyof typeof usageKinds], { id: usage.id }) : `${usage.kind} ${usage.id}`)
  .join(t('secrets.usageSeparator'))
