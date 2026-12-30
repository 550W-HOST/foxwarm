import type { RuntimeChoice } from './agentCreation'
import type { Message } from './components/chatShared'
import type { SessionRuntimeState } from './sessionRuntimeState'
import { t, type PlainMessageKey } from './i18n'
import { formatCount, formattingLocale } from './i18n/format'

export type RuntimeSwitchBlockReason = 'compacting' | 'waiting' | 'busy'

export interface RuntimeSwitchInfo {
  from: string
  to: string
  fromLabel?: string
  toLabel?: string
}

export interface RuntimeSwitchTarget {
  value: string
  label: string
  available: boolean
  current: boolean
}

export interface RuntimeSwitchSessionLike {
  runtime?: string | null
  runtimeName?: string | null
  busy?: boolean
  runtimeState?: SessionRuntimeState
}

export interface RuntimeSwitchMenuModel {
  current: string
  currentLabel: string
  targets: RuntimeSwitchTarget[]
  blocked: RuntimeSwitchBlockReason | null
}

export interface RuntimeSwitchPreview {
  from: string
  to: string
  messages: number
  summaries: number
  images: number
  textBytes: number
  omitted: number
  pruned: number
  interrupted: boolean
  historyVersion: number
  nextMessageSeq: number
}

export const RUNTIME_SWITCH_BLOCK_KEYS = {
  compacting: 'sessionList.runtimeSwitch.blocked.compacting',
  waiting: 'sessionList.runtimeSwitch.blocked.waiting',
  busy: 'sessionList.runtimeSwitch.blocked.busy',
} as const satisfies Record<RuntimeSwitchBlockReason, PlainMessageKey>

/** Product label of a persisted runtime selection. Configured ACP labels need setup status. */
export function runtimeLabel(value: string, choices?: readonly RuntimeChoice[]): string {
  if (value === 'foxwarm') return 'Foxwarm'
  if (value === 'claude-code') return 'Claude Code'
  if (value === 'acp') return 'ACP'
  return choices?.find(choice => choice.value === value)?.label || value
}

/** The runtime selection stored by a Session DTO, as used by the runtime-switch API. */
export function sessionRuntimeSelection(session: RuntimeSwitchSessionLike | null | undefined): string {
  if (session?.runtime !== 'acp') return 'foxwarm'
  return session.runtimeName || 'acp'
}

/**
 * Same target candidates as New session, with Foxwarm always offered. The current runtime is
 * marked and never selectable; an external Session whose configured runtime was removed still
 * gets its current item. Returns null when no available alternative exists, hiding the menu entry.
 */
export function buildRuntimeSwitchMenu(session: RuntimeSwitchSessionLike | null | undefined, choices: readonly RuntimeChoice[] | null | undefined): RuntimeSwitchMenuModel | null {
  if (!session || !choices) return null
  const current = sessionRuntimeSelection(session)
  const seen = new Set<string>(['foxwarm'])
  const targets: RuntimeSwitchTarget[] = [
    { value: 'foxwarm', label: 'Foxwarm', available: true, current: current === 'foxwarm' },
  ]
  for (const choice of choices) {
    if (choice.value === 'foxwarm' || seen.has(choice.value)) continue
    seen.add(choice.value)
    targets.push({ value: choice.value, label: choice.label, available: choice.available, current: choice.value === current })
  }
  if (!seen.has(current)) {
    targets.push({ value: current, label: runtimeLabel(current, choices), available: false, current: true })
  }
  if (!targets.some(target => !target.current && target.available)) return null
  const currentLabel = targets.find(target => target.current)?.label || runtimeLabel(current, choices)
  return { current, currentLabel, targets, blocked: runtimeSwitchBlockReason(session) }
}

/** Busy, waiting and compaction states the backend refuses to switch during. */
export function runtimeSwitchBlockReason(session: RuntimeSwitchSessionLike | null | undefined): RuntimeSwitchBlockReason | null {
  if (!session) return null
  const state = session.runtimeState
  if (state?.active?.phase === 'compaction' || state?.compaction) return 'compacting'
  if (state?.state === 'waiting' || state?.awaitingApproval || state?.waiting) return 'waiting'
  if (session.busy || state?.busy || state?.processing || state?.stopping || state?.state === 'requesting-model' || state?.state === 'running-tool') return 'busy'
  return null
}

/** The structured runtime switch event recognized without depending on `modelVisible` after projection. */
export function getRuntimeSwitchInfo(message: Message): RuntimeSwitchInfo | null {
  const value = message.__meta?.runtimeSwitch as RuntimeSwitchInfo | undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (typeof value.from !== 'string' || !value.from || typeof value.to !== 'string' || !value.to) return null
  return value
}

export function isRuntimeSwitchMessage(message: Message): boolean {
  return getRuntimeSwitchInfo(message) !== null
}

/** The single localized timeline line for a runtime switch event. */
export function formatRuntimeSwitchLine(info: RuntimeSwitchInfo): string {
  return t('timeline.runtimeSwitch', { from: info.fromLabel || runtimeLabel(info.from), to: info.toLabel || runtimeLabel(info.to) })
}

/** Decimal KB matching the 160 KB external limit. */
export function formatRuntimeTextSize(bytes: number): string {
  const kilobytes = Math.max(0, bytes) / 1000
  const maximumFractionDigits = kilobytes > 0 && kilobytes < 10 ? 1 : 0
  return t('sessionList.runtimeSwitch.sizeKb', { size: formatCount(kilobytes, { maximumFractionDigits }) })
}

/** One sentence describing the counts and text size brought into the next context. */
export function formatRuntimeSwitchBring(preview: RuntimeSwitchPreview): string {
  const items = [
    preview.summaries > 0 ? t('sessionList.runtimeSwitch.summaries', { count: preview.summaries }) : '',
    preview.messages > 0 ? t('sessionList.runtimeSwitch.messages', { count: preview.messages }) : '',
    preview.images > 0 ? t('sessionList.runtimeSwitch.images', { count: preview.images }) : '',
  ].filter(Boolean)
  if (!items.length) return t('sessionList.runtimeSwitch.bringsEmpty')
  const list = new Intl.ListFormat(formattingLocale(), { style: 'long', type: 'conjunction' }).format(items)
  return t('sessionList.runtimeSwitch.brings', { items: list, size: formatRuntimeTextSize(preview.textBytes) })
}

export function readRuntimeSwitchPreview(value: unknown): RuntimeSwitchPreview | null {
  if (!value || typeof value !== 'object') return null
  const data = value as RuntimeSwitchPreview
  return typeof data.from === 'string' && typeof data.to === 'string' && typeof data.interrupted === 'boolean'
    && [data.messages, data.summaries, data.images, data.textBytes, data.omitted, data.pruned, data.historyVersion, data.nextMessageSeq].every(Number.isSafeInteger)
    ? data : null
}
