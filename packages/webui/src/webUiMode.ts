import { useSyncExternalStore } from 'react'
import { API_BASE_PATH } from './config'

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
}

export function parseWebUiModeSettings(value: unknown): Pick<WebUiModeState, 'mode' | 'choicePending'> {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return {
    mode: raw.mode === 'simple' ? 'simple' : 'full',
    choicePending: raw.modeChoicePending === true && raw.mode !== 'simple',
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

/** Reads the settings once per page; a failed read keeps full mode. */
export function loadWebUiMode(): Promise<void> {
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

/** Records the installation's mode; the root switches layout when the server accepts it. */
export async function saveWebUiMode(mode: WebUiModeName): Promise<void> {
  const response = await fetch(`${API_BASE_PATH}/webui/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode }),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`)
  publish({ loaded: true, ...parseWebUiModeSettings(data?.settings) })
}

export function useWebUiMode(): WebUiModeState {
  return useSyncExternalStore(subscribe, getWebUiModeState, getWebUiModeState)
}
