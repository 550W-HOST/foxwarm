// Whether this runtime offers the master Node as a Code and terminal target, from the capability
// the Node directory publishes (`masterNode`). Three states: offered (true), absent (false) and
// unknown (null, before the directory answered or after it failed). Launches need it offered;
// only confirmed absence removes master targets a page restored. A page root marks it unknown
// when it starts; components rendered without a root (fixtures) see it offered, as file mode.
import { useEffect, useState, useSyncExternalStore } from 'react'
import { API_BASE_PATH } from './config'
import { t } from './i18n'

let offered: boolean | null = true
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export function setMasterNodeOffered(value: boolean | null): void {
  if (offered === value) return
  offered = value
  for (const listener of [...listeners]) listener()
}

export const masterNodeOffered = (): boolean | null => offered

export const useMasterNodeOffered = (): boolean | null => useSyncExternalStore(subscribe, masterNodeOffered)

/** The capability in a Node directory response; directories that predate it come from runtimes with master. */
export const directoryOffersMaster = (payload: unknown): boolean =>
  (payload as { masterNode?: unknown } | null)?.masterNode !== false

/** Records the capability from a successful directory response; a failed one changes nothing. */
export function recordDirectoryMasterNode(payload: unknown): void {
  setMasterNodeOffered(directoryOffersMaster(payload))
}

/** For a root that doesn't load the Node directory itself: loads it once and records the capability. */
export async function loadMasterNodeOffered(): Promise<boolean | null> {
  try {
    const response = await fetch(`${API_BASE_PATH}/nodes`)
    if (response.ok) recordDirectoryMasterNode(await response.json())
  } catch {
    // Unknown stays unknown.
  }
  return offered
}

/**
 * For a page root that doesn't load the Node directory itself (popup and embedded leaves): marks the
 * capability unknown when the root starts, then loads it. True once that load has settled.
 */
export function useMasterNodeRoot(): boolean {
  useState(() => { setMasterNodeOffered(null); return null })
  const [settled, setSettled] = useState(false)
  useEffect(() => { void loadMasterNodeOffered().then(() => setSettled(true)) }, [])
  return settled
}

/** Refuses a Code target on master unless the runtime is known to offer it, loading the capability if needed. */
export async function requireNodeTarget(nodeId: string): Promise<void> {
  if (nodeId === 'master' && offered === null) await loadMasterNodeOffered()
  if (!nodeTargetAllowed(nodeId)) throw new Error(t('chat.codeLaunch.chooseNode'))
}

/** Whether a Code or terminal target may be opened: master only when it is known to be offered. */
export const nodeTargetAllowed = (nodeId: string | null | undefined, masterOffered: boolean | null = offered): boolean =>
  nodeId !== 'master' || masterOffered === true
