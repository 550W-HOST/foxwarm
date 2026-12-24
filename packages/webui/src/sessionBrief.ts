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
  masterCwd?: string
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

/**
 * Opening a reader or returning to the page also picks up writes outside the file tools. With
 * `memory` it starts from the document there while that is still the current one, and keeps the
 * latest one in it.
 */
export function useBriefDocument(id: string | null, stamp?: BriefStamp, refreshOnly = false, memory?: { brief?: BriefDocument }) {
  const [documentState, setDocumentState] = useState<BriefDocument | undefined>(() => memory?.brief?.generation === stamp?.generation ? memory?.brief : undefined)
  useEffect(() => { if (memory && documentState) memory.brief = documentState }, [memory, documentState])
  useEffect(() => {
    if (!id) return
    let request: AbortController | undefined
    const load = async () => {
      if (document.hidden) return
      request?.abort()
      const controller = request = new AbortController()
      try {
        const response = await fetch(makeApiUrl(`/sessions/${encodeURIComponent(id)}/brief`), { signal: controller.signal })
        // A closed reader only needs the stamp published by GET on a context switch or return.
        if (refreshOnly) return
        if (!response.ok) throw new Error()
        const next = await response.json()
        if (!controller.signal.aborted) setDocumentState(next)
      } catch {
        if (!refreshOnly && !controller.signal.aborted) setDocumentState({ state: 'unavailable' })
      }
    }
    void load()
    document.addEventListener('visibilitychange', load)
    return () => { request?.abort(); document.removeEventListener('visibilitychange', load) }
  }, [id, stamp?.state, stamp?.generation, stamp?.updatedAt, refreshOnly])
  return documentState
}

/** Keep the opening baseline while this view is visible, even as new revisions arrive. */
export function useBriefBaseline(id: string, brief: BriefDocument) {
  const [baseline, setBaseline] = useState(() => readSeen()[id]?.text ?? brief.text)
  useEffect(() => {
    const { generation, text } = brief
    if (document.hidden || generation === undefined || text === undefined) return
    cached = nextSeen(readSeen(), id, generation, text)
    try { localStorage.setItem(key, JSON.stringify(cached)) } catch { /* Keep this page's copy. */ }
    window.dispatchEvent(new Event(change))
  }, [id, brief])
  return { baseline, clear: () => setBaseline(brief.text) }
}
