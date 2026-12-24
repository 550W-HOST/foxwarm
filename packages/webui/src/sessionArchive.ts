import { useCallback, useEffect, useRef, useState } from 'react'
import { API_BASE_PATH } from './config'
import type { Session } from './components/SessionListCore'
import { t } from './i18n'

const PAGE = 50

async function read(path: string, init?: RequestInit) {
  const response = await fetch(`${API_BASE_PATH}${path}`, init)
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error || t('common.requestFailed', { status: response.status }))
  return payload
}

const post = (path: string, body: unknown) =>
  read(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

/** Returns one Session to the ordinary lists. Its descendants keep their own state. */
export const unarchiveSession = (sessionId: string): Promise<void> =>
  post(`/sessions/${encodeURIComponent(sessionId)}/archive`, { archived: false })

/** The server's limit for one bulk change. */
export const SESSION_ARCHIVE_LIMIT = 200

/** Archives or restores several Sessions as one change: all of them, or none when it fails. */
export const archiveSessions = (sessionIds: string[], archived: boolean, includeDescendants: boolean): Promise<{ changedCount: number }> =>
  post('/session-list/archive', { sessionIds, archived, includeDescendants })

/** How many further Sessions archiving these with their descendants would archive. */
export const previewArchive = async (sessionIds: string[]): Promise<number> =>
  Number((await post('/session-list/archive/preview', { sessionIds })).descendants) || 0

/**
 * The archived Sessions of the Sessions page, wherever they sit in the tree. The server searches
 * and orders them; `revision` reloads the shown window after a catalog change.
 */
export function useArchivedSessions({ enabled, agent, query, revision }: { enabled: boolean; agent: string | null; query: string; revision: number }) {
  const [state, setState] = useState<{ rows: Session[]; total: number; loaded: boolean; error: string }>({ rows: [], total: 0, loaded: false, error: '' })
  const [target, setTarget] = useState(PAGE)
  const [attempt, setAttempt] = useState(0)
  const search = query.trim()
  const scope = `${agent ?? ''}\0${search}`
  const scopeRef = useRef(scope)
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const changed = scopeRef.current !== scope
    scopeRef.current = scope
    const count = changed ? PAGE : target
    if (changed) setTarget(PAGE)
    // Typing waits for a pause; everything else loads at once.
    const timer = window.setTimeout(() => {
      void (async () => {
        const rows: Session[] = []
        let total = 0
        while (rows.length < count) {
          const params = new URLSearchParams({ limit: String(Math.min(100, count - rows.length)), offset: String(rows.length) })
          if (agent) params.set('agent', agent)
          if (search) params.set('q', search)
          const page = await read(`/session-list/archived?${params}`, { signal: controller.signal })
          total = page.total
          rows.push(...page.sessions)
          if (page.sessions.length === 0 || rows.length >= total) break
        }
        if (!controller.signal.aborted) setState({ rows, total, loaded: true, error: '' })
      })().catch(cause => {
        if (!controller.signal.aborted) setState(current => ({ ...current, loaded: true, error: cause instanceof Error ? cause.message : String(cause) }))
      })
    }, changed && search ? 200 : 0)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [enabled, scope, target, revision, attempt])
  const loadMore = useCallback(() => setTarget(value => value + PAGE), [])
  const reload = useCallback(() => setAttempt(value => value + 1), [])
  return { ...state, hasMore: state.rows.length < state.total, loadMore, reload }
}

/** Parent and first children of a Session outside the loaded tree window, such as an archived one. */
export function useDetachedRelations(session: Session | null, revision: number) {
  const [relations, setRelations] = useState<{ id: string; parent: Session | null; children: Session[]; childTotal: number } | null>(null)
  const id = session?.id
  const parentId = session?.parentSessionId
  useEffect(() => {
    if (!id) return
    let current = true
    void Promise.all([
      parentId ? post('/session-list/by-id', { ids: [parentId], includePaths: false }) : null,
      post('/session-list/children', { mode: 'time', limit: 20, parents: [{ parentSessionId: id }] }),
    ]).then(([parent, children]) => {
      const group = children.children?.[0]
      if (current) setRelations({ id, parent: parent?.results?.[0]?.session ?? null, children: group?.sessions ?? [], childTotal: Number(group?.total) || 0 })
    }).catch(error => console.error('Failed to load Session relationships', error))
    return () => { current = false }
  }, [id, parentId, revision])
  return relations?.id === id ? relations : null
}
