import { useSyncExternalStore } from 'react'
import { API_BASE_PATH } from './config'
import { getLocale } from './i18n/core'
import { isMember, personalKey } from './memberAccess'
import { storeTopic } from './simpleTopic'

/**
 * The installation's WebUI mode (`mode` in the WebUI settings document). Simple mode shows one
 * conversation; full mode is the workbench. It is presentation only: both modes use the same
 * routes, authorization and approvals. An absent or unknown mode means full.
 */
export type WebUiModeName = 'simple' | 'full'

export interface WebUiModeState {
  /** The settings were read (or failed to read, which means full). */
  loaded: boolean
  mode: WebUiModeName
  /** A new installation has not chosen its mode yet: the first-run choice is shown. */
  choicePending: boolean
  /** The standalone root can switch modes; popups, embedded and scoped roots cannot. */
  switchable: boolean
  /** The first topic the first-run choice created, for the chosen layout to open. */
  firstSessionId?: string
  /** Only hosted settings offer a shared civil time zone. */
  timeZone?: string
}

export function parseWebUiModeSettings(value: unknown): Pick<WebUiModeState, 'mode' | 'choicePending' | 'timeZone'> {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return {
    mode: raw.mode === 'simple' ? 'simple' : 'full',
    choicePending: raw.modeChoicePending === true && raw.mode !== 'simple',
    ...(typeof raw.timeZone === 'string' ? { timeZone: raw.timeZone } : {}),
  }
}

let state: WebUiModeState = { loaded: false, mode: 'full', choicePending: false, switchable: false }
const listeners = new Set<() => void>()
let load: Promise<void> | null = null

function publish(next: Partial<WebUiModeState>) {
  state = { ...state, ...next }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const getWebUiModeState = () => state

export function deviceTimeZone(): string | undefined {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return undefined }
}

export function setSpaceTimeZone(timeZone: string) {
  publish({ timeZone })
}

/** Reads the settings once per page; a failed read keeps full mode. */
export function loadWebUiMode(): Promise<void> {
  if (isMember()) {
    let mode: WebUiModeName = 'full'
    try { if (localStorage.getItem(personalKey('mode')) === 'simple') mode = 'simple' } catch { /* session only */ }
    publish({ loaded: true, mode })
    return Promise.resolve()
  }
  load ??= fetch(`${API_BASE_PATH}/webui/settings`)
    .then(response => response.ok ? response.json() : null)
    .then(data => publish({ loaded: true, ...parseWebUiModeSettings(data?.settings) }))
    .catch(() => publish({ loaded: true }))
  return load
}

/** Reads the settings again, after first-run Setup records the pending mode choice. */
export function reloadWebUiMode(): Promise<void> {
  load = null
  return loadWebUiMode()
}

/** Marks this root as the one that may switch modes (the standalone administrator page). */
export function enableWebUiModeSwitch() {
  if (!state.switchable) publish({ switchable: true })
}

/**
 * Records the installation's mode; the root switches layout when the server accepts it. The
 * first-run choice also creates the first topic, welcomed in the page's language.
 */
export async function saveWebUiMode(mode: WebUiModeName): Promise<void> {
  if (isMember()) {
    try { localStorage.setItem(personalKey('mode'), mode) } catch { /* session only */ }
    publish({ mode, loaded: true })
    return
  }
  const response = await fetch(`${API_BASE_PATH}/webui/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode, locale: getLocale(),
      initialTimeZone: state.choicePending && state.timeZone ? deviceTimeZone() : undefined,
    }),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`)
  const firstSessionId = typeof data?.firstSessionId === 'string' && data.firstSessionId ? data.firstSessionId : undefined
  if (firstSessionId && mode === 'simple') storeTopic(firstSessionId)
  publish({ loaded: true, ...parseWebUiModeSettings(data?.settings), firstSessionId })
}

export function useWebUiMode(): WebUiModeState {
  return useSyncExternalStore(subscribe, getWebUiModeState, getWebUiModeState)
}
