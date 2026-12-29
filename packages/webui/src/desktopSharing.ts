import { useCallback, useEffect, useRef, useState } from 'react'
import { API_BASE_PATH } from './config'

/** The service a Node declares when its Foxwarm app can manage window sharing from here. */
export const DESKTOP_SHARING_SERVICE = 'desktop-sharing'

export type DesktopAccessMode = 'off' | 'selected' | 'all'

/** What a computer shares with desktop tools. `apps[].id` is opaque: only for stopping. */
export interface DesktopSharingStatus {
  mode: DesktopAccessMode
  windows: { id: string; application: string; title: string }[]
  apps: { id: string; name: string }[]
}

/** A window that can be shared now. Its title lives in the open picker only. */
export interface DesktopWindow {
  id: string
  application: string
  title: string
  canShareApp: boolean
  /** The app's ID in `apps[]`, on windows whose app can be shared. */
  appId?: string
  minimized?: boolean
}

export type DesktopSharingAction =
  | { action: 'share'; window: string; scope: 'window' | 'app' }
  | { action: 'stop'; scope: 'window' | 'app'; id: string }

/** Why a request failed, as far as the UI tells them apart. */
export type DesktopSharingFailure = 'unsupported' | 'offline' | 'forbidden' | 'window' | 'changed' | 'failed'

class DesktopSharingError extends Error {
  constructor(readonly failure: DesktopSharingFailure) { super(failure) }
}

const failureOf = (error: unknown): DesktopSharingFailure => error instanceof DesktopSharingError ? error.failure : 'failed'

async function request<T>(nodeId: string, path: string, init: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_PATH}/nodes/${encodeURIComponent(nodeId)}/desktop-sharing${path}`, { ...init, cache: 'no-store' })
  if (response.ok) return response.json()
  const code = (await response.json().catch(() => null))?.code
  throw new DesktopSharingError(response.status === 501 ? 'unsupported' : response.status === 503 ? 'offline' : response.status === 403 ? 'forbidden'
    : code === 'window_unavailable' ? 'window' : response.status === 409 ? 'changed' : 'failed')
}

export interface DesktopSharing {
  status: DesktopSharingStatus | null
  /** Listed while `listWindows` is set and the computer shares selected windows. */
  windows: DesktopWindow[] | null
  loading: boolean
  /** The computer couldn't be read or reached; its windows aren't listed then. */
  failure: DesktopSharingFailure | null
  /** The last share or stop failed. */
  notice: DesktopSharingFailure | null
  /** The window or app a request is running for. */
  pending: string | null
  reload: () => void
  /** Reads the state alone; null when that failed, which `failure` then says. */
  check: () => Promise<DesktopSharingStatus | null>
  act: (key: string, action: DesktopSharingAction) => Promise<void>
}

/** Failures after which nothing about the computer is known, so nothing can be shared or stopped. */
const LOST: ReadonlySet<DesktopSharingFailure> = new Set(['unsupported', 'offline', 'forbidden'])

/**
 * One computer's window sharing. Window titles are read only while `listWindows` is set, stay in
 * this component's memory and are dropped with it.
 *
 * This is the panel's only source of state. A read never overlaps a share or stop: starting one
 * drops the read that is under way, and reads asked for meanwhile run after it. A conflict (the
 * window closed, or someone changed the setting on the computer) reads everything again.
 */
export function useDesktopSharing(nodeId: string, { enabled = true, listWindows = false }: { enabled?: boolean; listWindows?: boolean } = {}): DesktopSharing {
  const [status, setStatus] = useState<DesktopSharingStatus | null>(null)
  const [windows, setWindows] = useState<DesktopWindow[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<DesktopSharingFailure | null>(null)
  const [notice, setNotice] = useState<DesktopSharingFailure | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const readRef = useRef<AbortController | null>(null)
  const actingRef = useRef(false)
  const readAfterRef = useRef(false)
  const mountedRef = useRef(true)
  const windowsRef = useRef(windows)
  windowsRef.current = windows

  /** Shows what the computer reported. A list belongs to Selected windows only. */
  const show = useCallback((next: DesktopSharingStatus) => {
    setStatus(next)
    setFailure(null)
    if (next.mode !== 'selected') setWindows(null)
  }, [])
  const lose = useCallback((cause: DesktopSharingFailure) => { setFailure(cause); setWindows(null) }, [])

  /** Reads the state, and the windows with it where they are listed. Resolves to the state unless it failed or was dropped. */
  const read = useCallback(async (withWindows: boolean): Promise<DesktopSharingStatus | null> => {
    if (actingRef.current) { readAfterRef.current = true; return null }
    readRef.current?.abort()
    const controller = new AbortController()
    readRef.current = controller
    const { signal } = controller
    setLoading(true)
    try {
      let next = await request<DesktopSharingStatus>(nodeId, '', { signal })
      let list: DesktopWindow[] | null = null
      if (withWindows && next.mode === 'selected') {
        try { list = (await request<{ windows: DesktopWindow[] }>(nodeId, '/windows', { signal })).windows }
        catch (error) {
          if (failureOf(error) !== 'changed') throw error
          next = await request<DesktopSharingStatus>(nodeId, '', { signal })
        }
      }
      if (signal.aborted) return null
      show(next)
      if (withWindows) setWindows(list)
      return next
    } catch (error) {
      if (!signal.aborted) lose(failureOf(error))
      return null
    } finally {
      if (!signal.aborted) { readRef.current = null; setLoading(false) }
    }
  }, [nodeId, show, lose])

  const load = useCallback(() => read(listWindows), [read, listWindows])
  const loadRef = useRef(load)
  loadRef.current = load

  useEffect(() => {
    if (!enabled) return
    setNotice(null)
    void load()
    return () => { readRef.current?.abort(); readRef.current = null; setLoading(false); setWindows(null) }
  }, [enabled, load])
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])

  const act = useCallback(async (key: string, action: DesktopSharingAction) => {
    if (actingRef.current) return
    actingRef.current = true
    readAfterRef.current = readRef.current !== null
    readRef.current?.abort()
    readRef.current = null
    setPending(key)
    setNotice(null)
    try {
      const next = await request<DesktopSharingStatus>(nodeId, '', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action) })
      if (!mountedRef.current) return
      show(next)
      // Selected windows was set again on the computer: the list is due.
      if (next.mode === 'selected' && !windowsRef.current) readAfterRef.current = true
    } catch (error) {
      if (!mountedRef.current) return
      const cause = failureOf(error)
      if (LOST.has(cause)) lose(cause)
      else { setNotice(cause); readAfterRef.current = true }
    } finally {
      actingRef.current = false
      if (mountedRef.current) {
        setPending(null)
        if (readAfterRef.current) void loadRef.current()
        else setLoading(false)
      }
    }
  }, [nodeId, show, lose])

  const reload = useCallback(() => { setNotice(null); void loadRef.current() }, [])
  const check = useCallback(() => { setNotice(null); return read(false) }, [read])
  return { status, windows, loading, failure, notice, pending, reload, check, act }
}

export interface DesktopWindowGroup {
  key: string
  application: string
  /** Set when the whole app can be shared: its ID, and the window that stands for it. */
  app: { id: string; window: string } | null
  windows: DesktopWindow[]
}

/** Windows by app, in the order the computer lists them; `filter` matches titles and app names. */
export function groupDesktopWindows(windows: readonly DesktopWindow[], filter = ''): DesktopWindowGroup[] {
  const needle = filter.trim().toLocaleLowerCase()
  const groups = new Map<string, DesktopWindowGroup>()
  for (const window of windows) {
    if (needle && !`${window.application}\n${window.title}`.toLocaleLowerCase().includes(needle)) continue
    const appId = window.canShareApp ? window.appId : undefined
    const key = appId ? `app:${appId}` : `name:${window.application}`
    const group = groups.get(key) ?? { key, application: window.application, app: appId ? { id: appId, window: window.id } : null, windows: [] }
    group.windows.push(window)
    groups.set(key, group)
  }
  return [...groups.values()]
}

export const sharedCount = (status: DesktopSharingStatus | null) => status ? status.windows.length + status.apps.length : 0
