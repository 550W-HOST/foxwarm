import { useCallback, useEffect, useRef, useState } from 'react'
import { API_BASE_PATH } from '../config'

/** Matches kept for one query; the count then reads `1,000+`. */
export const SESSION_FIND_MAX = 1000
const TYPING_PAUSE_MS = 400

export type SessionFindView = 'conversation' | 'detailed'
export interface SessionFind {
  /** `waiting` until typing pauses, `searching` while requests run. */
  status: 'idle' | 'waiting' | 'searching' | 'done' | 'error'
  /** Sequences of the matching messages, newest first; later answers only append. */
  seqs: number[]
  /** The limit was reached before the whole Session was read. */
  capped: boolean
}

const IDLE: SessionFind = { status: 'idle', seqs: [], capped: false }

/**
 * Find in Chat over the whole Session (D-webui-find-whole-session): literal matches from the
 * server, read in bounded requests from the newest message back. A changed query waits for a
 * pause in typing; `flush` runs it now, or runs a failed search again. Any change, and turning
 * it off, aborts the request in flight. A rewritten history (`historyVersion`) runs it again under
 * the same `key`; new messages don't.
 */
export function useSessionFind(sessionId: string, query: string, view: SessionFindView, enabled: boolean, historyVersion: number): SessionFind & { key: string; flush: () => void } {
  const text = query.trim()
  const active = enabled && !!text
  const key = active ? `${sessionId}\n${view}\n${text}` : ''
  const source = `${key}\n${historyVersion}`
  const [state, setState] = useState<{ source: string; find: SessionFind }>({ source: '', find: IDLE })
  const [run, setRun] = useState(0)
  // The query last run: typing waits, turning Find on and a new view don't.
  const lastText = useRef<string | null>(null)
  const immediate = useRef(false)
  const flush = useCallback(() => { immediate.current = true; setRun(value => value + 1) }, [])

  useEffect(() => {
    if (!enabled) lastText.current = null
    if (!active) { immediate.current = false; return }
    const controller = new AbortController()
    const publish = (find: SessionFind) => { if (!controller.signal.aborted) setState({ source, find }) }
    const search = async () => {
      lastText.current = text
      const seqs: number[] = []
      publish({ status: 'searching', seqs, capped: false })
      try {
        let before: number | null = null
        do {
          const params = new URLSearchParams({ query: text, view, ...(before ? { beforeSeq: String(before) } : {}) })
          const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history/find?${params}`, { signal: controller.signal })
          if (!response.ok) throw new Error(String(response.status))
          const page = await response.json() as { matches: number[]; nextBeforeSeq: number | null }
          seqs.push(...page.matches)
          before = page.nextBeforeSeq
          const capped = seqs.length > SESSION_FIND_MAX || seqs.length === SESSION_FIND_MAX && before !== null
          if (capped) before = null
          publish({ status: before === null ? 'done' : 'searching', seqs: seqs.slice(0, SESSION_FIND_MAX), capped })
        } while (before !== null && !controller.signal.aborted)
      } catch {
        publish({ status: 'error', seqs: seqs.slice(0, SESSION_FIND_MAX), capped: false })
      }
    }
    const pause = immediate.current || lastText.current === null || lastText.current === text ? 0 : TYPING_PAUSE_MS
    immediate.current = false
    const timer = window.setTimeout(() => void search(), pause)
    publish({ status: 'waiting', seqs: [], capped: false })
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [active, enabled, source, run, sessionId, text, view])

  const find = !active ? IDLE : state.source === source ? state.find : { ...IDLE, status: 'waiting' as const }
  return { ...find, key, flush }
}
