import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { webUiRealtime } from './realtime'
import { fetchSessionPlan, PlanReadGate, type SessionPlan } from './sessionPlan'

// Coalesces list notices into one read. Only a plan still in progress is polled, as a backstop
// for writes inside a long turn; `PlanReadGate` spaces out reads for a Session without a plan.
const REFRESH_DELAY_MS = 400
const POLL_MS = 15_000

/**
 * A Session's plan, or null when it has none. Its own tools write the plan during its turns, so
 * the realtime list stream's notices for the Session are enough to read it again; no other
 * channel is involved.
 */
export function useSessionPlan(sessionId: string | null): SessionPlan | null {
  const [state, setState] = useState<{ sessionId: string; plan: SessionPlan | null } | null>(null)
  const [nonce, setNonce] = useState(0)
  const gate = useMemo(() => new PlanReadGate(), [sessionId])
  const timerRef = useRef<{ id: number; due: number } | null>(null)
  const reload = useCallback((delay: number | null = 0) => {
    if (delay === null) return
    const due = Date.now() + Math.max(delay, REFRESH_DELAY_MS)
    if (timerRef.current) {
      if (timerRef.current.due <= due) return
      window.clearTimeout(timerRef.current.id)
    }
    timerRef.current = { due, id: window.setTimeout(() => { timerRef.current = null; setNonce(value => value + 1) }, due - Date.now()) }
  }, [])
  useEffect(() => () => { if (timerRef.current) window.clearTimeout(timerRef.current.id); timerRef.current = null }, [sessionId])

  useEffect(() => {
    if (!sessionId) return
    const controller = new AbortController()
    gate.started()
    fetchSessionPlan(sessionId, controller.signal)
      .then(plan => { if (!controller.signal.aborted) { gate.settled(plan !== null); setState({ sessionId, plan }) } })
      .catch(error => { if (!controller.signal.aborted) console.warn('Failed to load the plan', error) })
    return () => controller.abort()
  }, [sessionId, nonce, gate])

  useEffect(() => {
    if (!sessionId) return
    return webUiRealtime.subscribeSessionList([sessionId], {
      onMessage: message => {
        if (message.type !== 'session-list-delta') return
        const row = Array.isArray(message.sessions) ? message.sessions.find((session: { id?: unknown }) => session?.id === sessionId) : undefined
        reload(gate.changed(typeof row?.busy === 'boolean' ? row.busy : undefined))
      },
      onOpen: () => reload(gate.opened()),
    })
  }, [sessionId, reload, gate])

  const plan = state?.sessionId === sessionId ? state.plan : null
  const active = !!plan && (plan.status === 'running' || plan.status === 'waiting')
  useEffect(() => {
    if (!sessionId || !active) return
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') reload() }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [sessionId, active, reload])

  return plan
}
