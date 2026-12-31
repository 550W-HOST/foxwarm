import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_PATH } from './config'
import type { Message } from './components/chatShared'
import { useI18n } from './i18n/react'
import { SelectableHistory, selectionTargets } from './messageSelection'

const NONE: ReadonlySet<string> = new Set()
const NO_MESSAGES: Message[] = []

export type MessageDeletion = {
  selected: ReadonlySet<string>
  toggle: (key: string, extend: boolean) => void
  selectRest: () => void
  /** Later messages remain that aren't chosen. */
  hasRest: boolean
  count: number
  tokens: number
  /** The history was rewritten, so the choice was dropped. */
  changed: boolean
  /** Deletes the choice. True once deleted, false when it was dropped instead; throws what to show. */
  remove: () => Promise<boolean>
}

/** Choosing messages of the current history to delete, against one version of that history. */
export function useMessageDeletion(sessionId: string, active: boolean, messages: Message[], historyVersion: number): MessageDeletion {
  const { t } = useI18n()
  const [selected, setSelected] = useState(NONE)
  const [changed, setChanged] = useState(false)
  const lastRef = useRef<string | null>(null)
  const source = active ? messages : NO_MESSAGES
  const history = useMemo(() => new SelectableHistory(source), [source])
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const choose = useCallback((next: ReadonlySet<string>) => { setChanged(false); setSelected(next) }, [])
  const drop = useCallback(() => { lastRef.current = null; setSelected(NONE); setChanged(true) }, [])

  useEffect(() => { lastRef.current = null; setSelected(NONE); setChanged(false) }, [active, sessionId])
  const versionRef = useRef(historyVersion)
  useEffect(() => {
    if (versionRef.current === historyVersion) return
    versionRef.current = historyVersion
    if (selectedRef.current.size) drop()
  }, [historyVersion, drop])

  const toggle = useCallback((key: string, extend: boolean) => {
    const from = extend && lastRef.current && history.has(lastRef.current) ? lastRef.current : key
    choose(history.set(selectedRef.current, from, key, !selectedRef.current.has(key)))
    lastRef.current = key
  }, [choose, history])
  const rest = useMemo(() => history.rest(selected), [history, selected])
  const { count, tokens } = useMemo(() => history.summary(selected), [history, selected])

  const remove = async () => {
    const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...selectionTargets(selected), historyVersion }),
    })
    if (response.ok) return true
    const failure = await response.json().catch(() => ({}))
    if (failure.code === 'HISTORY_CHANGED') { drop(); return false }
    throw new Error(failure.code === 'SESSION_RUNNING' ? t('chat.deleteMessages.running') : failure.error || t('chat.deleteMessages.failed'))
  }

  return { selected, toggle, selectRest: () => choose(rest), hasRest: rest.size > selected.size, count, tokens, changed, remove }
}
