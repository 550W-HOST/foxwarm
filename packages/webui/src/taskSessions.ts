import { useEffect, useState } from 'react'
import { makeApiUrl } from './config'
import { webUiRealtime } from './realtime'
import type { SessionQuestionsProjection } from './sessionQuestions'

/** What the Tasks page shows of a Session that owns or created a Task. */
export interface TaskSession { id: string; name: string; questions: SessionQuestionsProjection | null }
type SessionRow = { id?: string; displayName?: string; questions?: SessionQuestionsProjection | null }

const project = (row: SessionRow, fallback: string): TaskSession => ({ id: row.id || fallback, name: row.displayName?.trim() || '', questions: row.questions ?? null })

/** Applies pushed rows. A Session is listed under the ID its Task names, which may be an alias. */
export function mergeTaskSessions(current: Readonly<Record<string, TaskSession>>, rows: readonly SessionRow[]): Readonly<Record<string, TaskSession>> {
  const byId = new Map(rows.filter(row => row.id).map(row => [row.id!, row]))
  const changed = Object.entries(current).filter(([, session]) => byId.has(session.id))
  return changed.length ? { ...current, ...Object.fromEntries(changed.map(([key, session]) => [key, project(byId.get(session.id)!, key)])) } : current
}

/** The Sessions of the loaded Tasks by the ID a Task names; those of `live` follow the list's pushes. */
export function useTaskSessions(ids: readonly string[], live: readonly string[]): Readonly<Record<string, TaskSession>> {
  const [sessions, setSessions] = useState<Readonly<Record<string, TaskSession>>>({})
  const [opened, setOpened] = useState(0)
  const key = [...new Set(ids)].sort().join('\n')
  useEffect(() => {
    if (!key) return
    const controller = new AbortController()
    const all = key.split('\n')
    const chunks = Array.from({ length: Math.ceil(all.length / 100) }, (_, index) => all.slice(index * 100, index * 100 + 100))
    void Promise.all(chunks.map(async ids => {
      const response = await fetch(makeApiUrl('/session-list/by-id'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, includePaths: false }), signal: controller.signal,
      })
      if (!response.ok) return []
      const payload = await response.json() as { results?: { requestedId: string; session?: SessionRow | null }[] }
      return (payload.results || []).flatMap(item => item.session ? [[item.requestedId, project(item.session, item.requestedId)] as const] : [])
    })).then(results => { if (!controller.signal.aborted) setSessions(Object.fromEntries(results.flat())) }).catch(() => {})
    return () => controller.abort()
  }, [key, opened])

  const watched = [...new Set(live.map(id => sessions[id]?.id).filter((id): id is string => !!id))].sort().join('\n')
  useEffect(() => {
    if (!watched) return
    let first = true
    return webUiRealtime.subscribeSessionList(watched.split('\n'), {
      onMessage: message => {
        if (message.type === 'session-list-delta' && Array.isArray(message.sessions)) setSessions(current => mergeTaskSessions(current, message.sessions as SessionRow[]))
      },
      // After a reconnection, pushes may have been missed.
      onOpen: () => { if (!first) setOpened(count => count + 1); first = false },
    })
  }, [watched])
  return sessions
}

/** Adds the Tasks that wait for the user, which may be older than those loaded, newest first; `omitted` no longer counts them. */
export function mergeWaitingTasks<T extends { id: string; status: string; updatedAt: number }>(list: { tasks: readonly T[]; omitted: Readonly<Record<string, number>> }, waiting: readonly T[]): { tasks: T[]; omitted: Record<string, number> } {
  const current = new Map(waiting.map(task => [task.id, task]))
  const loaded = new Set(list.tasks.map(task => task.id))
  const older = waiting.filter(task => !loaded.has(task.id))
  return {
    tasks: [...list.tasks.map(task => { const read = current.get(task.id); return read && read.updatedAt >= task.updatedAt ? read : task }), ...older]
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)),
    omitted: Object.fromEntries(Object.entries(list.omitted).map(([status, count]) => [status, Math.max(0, count - older.filter(task => task.status === status).length)])),
  }
}

/** Whether a Task waits for the user: it is unfinished and its owner has an open question or approval. */
export const taskNeedsAnswer = (task: { status: string; ownerSessionId?: string | null }, sessions: Readonly<Record<string, Pick<TaskSession, 'questions'>>>): boolean =>
  (task.status === 'open' || task.status === 'active') && !!task.ownerSessionId && (sessions[task.ownerSessionId]?.questions?.open ?? 0) > 0
