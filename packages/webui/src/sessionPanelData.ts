// Reads for the Session panel's Tasks and Files sections.
import { useEffect, useRef, useState } from 'react'
import { makeApiUrl } from './config'
import { TASK_COUNTS_EVENT } from './components/WorkbenchStatusBar'
import type { SessionPanelMemory } from './sessionPanelMemory'

export interface PanelTask {
  id: string
  title: string
  status: string
  ownerSessionId?: string | null
  createdBySessionId?: string | null
  updatedAt?: number
}

/** A Session's Tasks as last read. */
export interface SessionTasks { tasks: PanelTask[]; total: number; failed: boolean }

const TASK_POLL_MS = 60_000
// Files re-read on the Session's activity, at most this often while it keeps changing.
const FILES_MIN_INTERVAL_MS = 3_000
// While the index backfill has not covered older activity, Files checks again this often.
const FILES_COVERAGE_RECHECK_MS = 15_000

const text = (value: unknown) => typeof value === 'string' && value ? value : null

function parseTask(value: unknown): PanelTask | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const id = text(row.id), title = text(row.title), status = text(row.status)
  if (!id || !title || !status) return null
  return { id, title, status, ownerSessionId: text(row.ownerSessionId), createdBySessionId: text(row.createdBySessionId), updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : undefined }
}

// The route's largest page.
const TASK_PAGE = 50

async function taskPage(sessionId: string, status: string, limit: number, offset: number, signal: AbortSignal) {
  const url = makeApiUrl('/tasks')
  url.searchParams.set('sessionId', sessionId)
  url.searchParams.set('status', status)
  url.searchParams.set('limit', String(limit))
  if (offset) url.searchParams.set('offset', String(offset))
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error('Tasks unavailable')
  const data = await response.json() as { tasks?: unknown[]; total?: unknown }
  return { tasks: (data.tasks || []).map(parseTask).filter((task): task is PanelTask => !!task), total: typeof data.total === 'number' ? data.total : 0 }
}

/**
 * The first `count` Tasks of one status, newest update first, read in pages, and their total.
 * A Task that moves between pages appears once; when the total changes during the read (a Task
 * created, finished or reopened), the prefix is read once more so a new one isn't skipped.
 */
async function taskRun(sessionId: string, status: string, count: number, signal: AbortSignal, readOrder: () => number) {
  for (let attempt = 0; ; attempt++) {
    // Each Task with the order of the read that returned it.
    const tasks = new Map<string, { task: PanelTask; read: number }>()
    let read = 0, total = -1, changed = false
    do {
      const page = await taskPage(sessionId, status, Math.min(TASK_PAGE, Math.max(1, count - tasks.size)), read, signal)
      if (total >= 0 && page.total !== total) changed = true
      total = page.total
      read += page.tasks.length
      const order = readOrder()
      for (const task of page.tasks) if (!tasks.has(task.id)) tasks.set(task.id, { task, read: order })
      if (!page.tasks.length) break
    } while (tasks.size < Math.min(count, total) && read < total)
    if (!changed || attempt > 0) return { tasks: [...tasks.values()].slice(0, count), total }
  }
}

const byUpdated = (a: PanelTask, b: PanelTask) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)

/**
 * The first `count` Tasks a Session created or owns, in the panel's order: active, then open,
 * then finished (completed or cancelled), newest update first within each. `total` counts every
 * Task of the Session, all of which further reads reach.
 */
export async function fetchSessionTasks(sessionId: string, count: number, signal: AbortSignal): Promise<{ tasks: PanelTask[]; total: number }> {
  let reads = 0
  const runs = await Promise.all(['active', 'open', 'completed', 'cancelled'].map(status => taskRun(sessionId, status, count, signal, () => ++reads)))
  // A Task that changed status between the reads appears once, as the more recent read saw it.
  const latest = new Map<string, number>()
  for (const run of runs) for (const { task, read } of run.tasks) if ((latest.get(task.id) ?? -1) < read) latest.set(task.id, read)
  const [active, open, completed, cancelled] = runs.map(run => ({ total: run.total, tasks: run.tasks.filter(({ task, read }) => latest.get(task.id) === read).map(({ task }) => task) }))
  const finished = [...completed.tasks, ...cancelled.tasks].sort(byUpdated)
  return {
    tasks: [...active.tasks, ...open.tasks, ...finished].slice(0, count),
    total: active.total + open.total + completed.total + cancelled.total,
  }
}

/**
 * A Session's first `count` Tasks (starting at `initial`), read again when `refreshKey` changes
 * (the panel passes a count of the Session's finished turns), when Tasks change on this page, when
 * the page becomes visible and every minute while it is. Tasks have no realtime events of their
 * own. `loadMore(step)` reads `step` more and grows `count` only when that read succeeds. It
 * starts from the Tasks and count in `memory`, and keeps them there.
 */
export function useSessionTasks(sessionId: string, refreshKey: unknown, initial: number, memory: SessionPanelMemory) {
  const [state, setState] = useState<SessionTasks & { sessionId: string } | null>(() => memory.tasks ? { sessionId, ...memory.tasks } : null)
  const [count, setCount] = useState(memory.shown.tasks ?? initial)
  useEffect(() => { if (state?.sessionId === sessionId) memory.tasks = { tasks: state.tasks, total: state.total, failed: state.failed } }, [memory, sessionId, state])
  const [nonce, setNonce] = useState(0)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const bump = () => { if (!document.hidden) setNonce(value => value + 1) }
    const timer = window.setInterval(bump, TASK_POLL_MS)
    window.addEventListener(TASK_COUNTS_EVENT, bump)
    document.addEventListener('visibilitychange', bump)
    return () => { window.clearInterval(timer); window.removeEventListener(TASK_COUNTS_EVENT, bump); document.removeEventListener('visibilitychange', bump) }
  }, [])
  const countRef = useRef(count)
  countRef.current = count
  useEffect(() => {
    const controller = new AbortController()
    const requested = countRef.current
    // A refresh started before "Show more" grew the count doesn't shrink the list again.
    fetchSessionTasks(sessionId, requested, controller.signal)
      .then(result => { if (!controller.signal.aborted && requested === countRef.current) setState({ sessionId, ...result, failed: false }) })
      .catch(() => { if (!controller.signal.aborted) setState(current => ({ sessionId, tasks: current?.sessionId === sessionId ? current.tasks : [], total: current?.sessionId === sessionId ? current.total : 0, failed: true })) })
    return () => controller.abort()
  }, [sessionId, refreshKey, nonce])
  const loadMore = async (step: number) => {
    const next = countRef.current + step
    setBusy(true)
    try {
      const result = await fetchSessionTasks(sessionId, next, new AbortController().signal)
      setState({ sessionId, ...result, failed: false })
      setCount(next)
      memory.shown.tasks = next
    } catch { /* the control stays to try again */ } finally { setBusy(false) }
  }
  return { state: state?.sessionId === sessionId ? state : null, busy, loadMore }
}

export interface PanelFile {
  path: string
  nodeId: string
  lastAt: number
  lastSeq: number
  sessionId: string
  /** Memory: the Agent, the memory-relative path in `path` and the file on master. */
  agent?: string
  fullPath?: string | null
  /** Sent: the delivered file name. */
  name?: string
  deleted?: boolean
  /** False for a path the execution could not make absolute: listed, but it opens nothing. */
  located: boolean
}

/** A group's files as read, newest first, and whether the server may hold more after them. */
export interface PanelFileGroup { items: PanelFile[]; more: boolean }
export interface SessionFiles {
  changed: PanelFileGroup
  memory: PanelFileGroup
  sent: PanelFileGroup
  complete: boolean
  /** Where the Session's relative paths start: its cwd, or on master its Agent directory. */
  cwd: string | null
  /** The Node that directory is on. */
  cwdNode: string
}

function parseGroup(value: unknown): PanelFileGroup {
  const group = value && typeof value === 'object' ? value as { items?: unknown[]; more?: unknown } : {}
  const items = (Array.isArray(group.items) ? group.items : []).flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const row = item as Record<string, unknown>
    const path = text(row.path), sessionId = text(row.sessionId)
    if (!path || !sessionId) return []
    return [{
      path,
      nodeId: text(row.nodeId) || 'master',
      lastAt: typeof row.lastAt === 'number' ? row.lastAt : 0,
      lastSeq: typeof row.lastSeq === 'number' ? row.lastSeq : 0,
      sessionId,
      ...(text(row.agent) ? { agent: text(row.agent)! } : {}),
      ...('fullPath' in row ? { fullPath: text(row.fullPath) } : {}),
      ...(text(row.name) ? { name: text(row.name)! } : {}),
      ...(row.deleted === true ? { deleted: true } : {}),
      located: row.located !== false,
    }]
  })
  return { items, more: group.more === true }
}

export function parseSessionFiles(value: unknown): SessionFiles {
  const data = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const coverage = data.coverage && typeof data.coverage === 'object' ? data.coverage as { complete?: unknown } : {}
  return { changed: parseGroup(data.changed), memory: parseGroup(data.memory), sent: parseGroup(data.sent), complete: coverage.complete !== false, cwd: text(data.cwd), cwdNode: text(data.cwdNode) || 'master' }
}

/**
 * The files a Session (or with `tree` its subtree) changed or sent. It reads again when `change`
 * changes (the panel passes the message counts and busy states in scope, which move with every
 * row a turn appends), at most every few seconds and always once after the last change, and
 * now and then while the index is still covering older activity. It starts from the files in
 * `memory`, and keeps them there.
 */
export function useSessionFiles(sessionId: string, tree: boolean, change: string, memory: SessionPanelMemory) {
  const [state, setState] = useState<{ key: string; files: SessionFiles | null; failed: boolean } | null>(() => memory.files ? { ...memory.files, failed: false } : null)
  useEffect(() => { if (state?.files) memory.files = { key: state.key, files: state.files } }, [memory, state])
  const lastRead = useRef(0)
  const [due, setDue] = useState(0)
  const key = `${sessionId}\n${tree ? 1 : 0}`
  const seenChange = useRef(change)
  useEffect(() => {
    // The first read follows the key; later changes read again.
    if (seenChange.current === change) return
    seenChange.current = change
    const wait = FILES_MIN_INTERVAL_MS - (Date.now() - lastRead.current)
    if (wait <= 0) { setDue(value => value + 1); return }
    const timer = window.setTimeout(() => setDue(value => value + 1), wait)
    return () => window.clearTimeout(timer)
  }, [change])
  const incomplete = state?.key === key && state.files?.complete === false
  useEffect(() => {
    if (!incomplete) return
    const timer = window.setTimeout(() => setDue(value => value + 1), FILES_COVERAGE_RECHECK_MS)
    return () => window.clearTimeout(timer)
  }, [incomplete, state])
  useEffect(() => {
    const controller = new AbortController()
    lastRead.current = Date.now()
    fetch(makeApiUrl(`/sessions/${encodeURIComponent(sessionId)}/files${tree ? '?tree=1' : ''}`), { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Files unavailable')
        const files = parseSessionFiles(await response.json())
        if (!controller.signal.aborted) setState({ key, files, failed: false })
      })
      .catch(() => { if (!controller.signal.aborted) setState(current => ({ key, files: current?.key === key ? current.files : null, failed: true })) })
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, due])
  return state?.key === key ? state : null
}

/** The route's deepest read. */
export const FILES_MAX_DEPTH = 8

export type PanelFileGroupName = 'changed' | 'memory' | 'sent'

/**
 * One group's next `limit` files after `offset`. `depth` widens how much history the server reads
 * for them when one file was changed very many times.
 */
export async function fetchSessionFilesPage(sessionId: string, tree: boolean, group: PanelFileGroupName, offset: number, limit: number, depth: number, signal?: AbortSignal): Promise<PanelFileGroup> {
  const query = new URLSearchParams({ ...(tree ? { tree: '1' } : {}), group, offset: String(offset), limit: String(limit), depth: String(depth) })
  const response = await fetch(makeApiUrl(`/sessions/${encodeURIComponent(sessionId)}/files?${query}`), { signal })
  if (!response.ok) throw new Error('Files unavailable')
  return parseSessionFiles(await response.json())[group]
}

/**
 * A path as the panel shows it, split into folder and name: relative to the Session's cwd when
 * the file is inside it on the same Node (`sameNode`), otherwise in full.
 */
export function panelPath(path: string, cwd: string | null | undefined, sameNode = true): { folder: string; name: string } {
  const base = cwd && sameNode ? cwd.replace(/\/+$/, '') : ''
  const shown = base && path.startsWith(base + '/') ? path.slice(base.length + 1) : path
  const slash = shown.lastIndexOf('/')
  return slash < 0 ? { folder: '', name: shown } : { folder: shown.slice(0, slash + 1), name: shown.slice(slash + 1) }
}
