import { t } from '../i18n/core'
import type { SecretPlace } from '../providerKeys'

const placeKinds = {
  provider: 'secrets.usage.provider',
  model: 'secrets.usage.model',
  channel: 'secrets.usage.channel',
  mcp: 'secrets.usage.mcp',
  setting: 'secrets.usage.setting',
  agent: 'secrets.usage.agent',
} as const

function placeText({ kind, id, field }: SecretPlace): string {
  const place = kind in placeKinds ? t(placeKinds[kind as keyof typeof placeKinds], { id }) : `${kind} ${id}`
  return field === 'extraHeaders' ? t('secrets.usage.headers', { place })
    : field === 'textRedaction' ? t('secrets.usage.textRedaction', { place }) : place
}

/** Where a secret is used, as one readable list. */
export const secretUsageText = (places: readonly SecretPlace[]) => places.map(placeText).join(t('secrets.usageSeparator'))
