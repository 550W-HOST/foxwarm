/**
 * Send delivery modes chosen in the composer and shown on queued and delivered messages.
 * `now` is ordinary input; `no-wake` is saved without waking the Session; `when-idle` is held
 * until the Session finishes its current work.
 */
import type { SendKeyMode } from './chatPreferences'
import { isImeComposing, modifierKeyLabel } from './sendKey'

export type SendDelivery = 'now' | 'no-wake' | 'when-idle'

export const isHeldDelivery = (value: unknown): value is Exclude<SendDelivery, 'now'> =>
  value === 'no-wake' || value === 'when-idle'

type KeyLike = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'isComposing' | 'keyCode'>

/**
 * Alt added to the send key sends when idle; Alt+Shift sends without waking.
 * Returns null for any other key, including the ordinary send key.
 */
export const deliveryForSendKey = (event: KeyLike, mode: SendKeyMode): Exclude<SendDelivery, 'now'> | null => {
  if (event.key !== 'Enter' || !event.altKey || isImeComposing(event)) return null
  if (!(event.ctrlKey || event.metaKey || mode === 'enter')) return null
  return event.shiftKey ? 'no-wake' : 'when-idle'
}

const altLabel = (platform?: string) => modifierKeyLabel(platform) === 'Cmd' ? 'Option' : 'Alt'

/** Visible shortcut of each delivery in the given send-key mode. */
export const deliveryShortcutLabel = (delivery: SendDelivery, mode: SendKeyMode, platform?: string): string => {
  const prefix = mode === 'enter' ? '' : `${modifierKeyLabel(platform)}+`
  if (delivery === 'now') return `${prefix}Enter`
  const alt = altLabel(platform)
  return delivery === 'when-idle' ? `${prefix}${alt}+Enter` : `${prefix}${alt}+Shift+Enter`
}
