import { useEffect, useState, useSyncExternalStore } from 'react'
import { makeApiUrl } from './config'
import { personalKey } from './memberAccess'

export interface BriefStamp {
  state: 'unbound' | 'missing' | 'ok' | 'too-large' | 'not-text' | 'unavailable'
  generation?: string
  updatedAt?: number
  bytes?: number
}
export interface BriefDocument extends BriefStamp {
  text?: string
  path?: string
  codeTarget?: { nodeId: string; resolvedPath: string }
}
export const hasBrief = (stamp?: BriefStamp) => !!stamp && stamp.state !== 'missing' && stamp.state !== 'unbound'

interface Seen { generation: string; text?: string }
const key = personalKey('foxwarm_brief_seen_v1')
const change = 'foxwarm-brief-seen'
let cached: Record<string, Seen> | undefined
function readSeen() {
  if (!cached) {
    try { cached = JSON.parse(localStorage.getItem(key) || '{}') } catch { /* Browser storage unavailable. */ }
  }
  return cached ??= {}
}
export function nextSeen(previous: Record<string, Seen>, id: string, generation: string, text: string) {
  const seen: Seen = { generation }
  if (new TextEncoder().encode(text).length <= 64 * 1024) seen.text = text
  return Object.fromEntries([[id, seen] as const, ...Object.entries(previous).filter(([other]) => other !== id).slice(0, 49)])
}
function subscribe(notify: () => void) {
  const sync = (event: StorageEvent) => {
    if (event.key !== key && event.key !== null) return
    cached = undefined
    notify()
  }
  window.addEventListener(change, notify)
  window.addEventListener('storage', sync)
  return () => { window.removeEventListener(change, notify); window.removeEventListener('storage', sync) }
}
export function useBriefUnread(id: string | null, stamp?: BriefStamp) {
  const generation = useSyncExternalStore(subscribe, () => id && readSeen()[id]?.generation)
  return stamp?.state === 'ok' && stamp.generation !== generation
}

/** Opening a reader or returning to the page also picks up writes outside the file tools. */
export function useBriefDocument(id: string, stamp?: BriefStamp) {
  const [documentState, setDocumentState] = useState<BriefDocument>()
  useEffect(() => {
    let request: AbortController | undefined
    const load = async () => {
      if (document.hidden) return
      request?.abort()
      const controller = request = new AbortController()
      try {
        const response = await fetch(makeApiUrl(`/sessions/${encodeURIComponent(id)}/brief`), { signal: controller.signal })
        if (!response.ok) throw new Error()
        const next = await response.json()
        if (!controller.signal.aborted) setDocumentState(next)
      } catch {
        if (!controller.signal.aborted) setDocumentState({ state: 'unavailable' })
      }
    }
    void load()
    document.addEventListener('visibilitychange', load)
    return () => { request?.abort(); document.removeEventListener('visibilitychange', load) }
  }, [id, stamp?.state, stamp?.generation, stamp?.updatedAt])
  return documentState
}

/** Mounted only while the reader is open. */
export function useMarkBriefSeen(id: string, brief: BriefDocument) {
  useEffect(() => {
    const { generation, text } = brief
    if (generation === undefined || text === undefined) return
    const mark = () => {
      if (document.hidden) return
      cached = nextSeen(readSeen(), id, generation, text)
      try { localStorage.setItem(key, JSON.stringify(cached)) } catch { /* Keep this page's copy. */ }
      window.dispatchEvent(new Event(change))
    }
    mark()
    document.addEventListener('visibilitychange', mark)
    return () => document.removeEventListener('visibilitychange', mark)
  }, [id, brief.generation, brief.text])
}
