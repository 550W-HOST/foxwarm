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
  /** The history on screen is the current one, whole; until then nothing can be chosen or deleted. */
  ready: boolean
  /** Later messages remain that aren't chosen. */
  hasRest: boolean
  count: number
  tokens: number
  /** The history was rewritten, so the choice was dropped. */
  changed: boolean
  /** Deletes the choice. True once deleted, false when it was dropped instead; throws what to show. */
  remove: () => Promise<boolean>
}

/**
 * Choosing messages of the current history to delete. `loadedVersion` is the history version of
 * `messages`, null while they aren't all there, and `currentVersion` the Session's, which arrives
 * first after a rewrite. A choice belongs to the version it was made in.
 */
export function useMessageDeletion(sessionId: string, active: boolean, messages: Message[], loadedVersion: number | null, currentVersion: number): MessageDeletion {
  const { t } = useI18n()
  const [selected, setSelected] = useState(NONE)
  const [changed, setChanged] = useState(false)
  const lastRef = useRef<string | null>(null)
  const source = active ? messages : NO_MESSAGES
  const history = useMemo(() => new SelectableHistory(source), [source])
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const ready = loadedVersion === currentVersion
  const versionRef = useRef(currentVersion)
  versionRef.current = currentVersion
  const chosenVersion = useRef(currentVersion)
  // The deletion under way rewrites the history too.
  const removing = useRef(false)
  const choose = useCallback((next: ReadonlySet<string>) => { chosenVersion.current = versionRef.current; setChanged(false); setSelected(next) }, [])
  const drop = useCallback(() => { lastRef.current = null; setSelected(NONE); setChanged(true) }, [])

  useEffect(() => { lastRef.current = null; setSelected(NONE); setChanged(false) }, [active, sessionId])
  useEffect(() => {
    if (selectedRef.current.size && !removing.current && chosenVersion.current !== currentVersion) drop()
  }, [currentVersion, drop])

  const toggle = useCallback((key: string, extend: boolean) => {
    if (!ready) return
    const from = extend && lastRef.current && history.has(lastRef.current) ? lastRef.current : key
    choose(history.set(selectedRef.current, from, key, !selectedRef.current.has(key)))
    lastRef.current = key
  }, [choose, history, ready])
  const rest = useMemo(() => history.rest(selected), [history, selected])
  const { count, tokens } = useMemo(() => history.summary(selected), [history, selected])

  const remove = async () => {
    removing.current = true
    try {
      return await request()
    } catch (error) {
      if (chosenVersion.current === versionRef.current) throw error
      drop()
      return false
    } finally {
      removing.current = false
    }
  }
  const request = async () => {
    const response = await fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/history/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...selectionTargets(selected), historyVersion: chosenVersion.current }),
    })
    if (response.ok) return true
    const failure = await response.json().catch(() => ({}))
    if (failure.code === 'HISTORY_CHANGED') { drop(); return false }
    throw new Error(failure.code === 'SESSION_RUNNING' ? t('chat.deleteMessages.running') : t('chat.deleteMessages.failed'))
  }

  return { selected, toggle, ready, selectRest: () => choose(rest), hasRest: ready && rest.size > selected.size, count, tokens, changed, remove }
}
