import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DisplayPosition } from './conversationActivity'
import type { PlainActivityStep } from './plainActivity'
import type { Message } from './chatShared'
import { conversationUrl } from './useConversationPages'

type Direction = 'initial' | 'earlier' | 'later'
type Details = { messages: Message[]; steps: PlainActivityStep[]; prev?: string; next?: string; through?: string; throughSeq: number }
const empty: Details = { messages: [], steps: [], throughSeq: 0 }

/** Only an open disclosure holds technical messages. Its cursor and lifetime are independent of outer pages. */
export function useConversationDetails(sessionId: string, row: DisplayPosition | undefined, expanded: boolean, prepare: () => void, around?: number) {
  const [page, setPage] = useState(empty)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState<Direction | null>(null)
  const request = useRef<AbortController | null>(null)
  const { key = '', query, version, lastSeq = 0 } = row ?? {}
  const prepareRef = useRef(prepare)
  prepareRef.current = prepare
  const displayed = useRef(page)
  displayed.current = page
  const read = useCallback(async (direction: Direction, previous: Details) => {
    if (request.current) return
    const controller = request.current = new AbortController()
    const params = new URLSearchParams(query)
    params.set('version', String(version))
    params.set('row', key)
    if (direction === 'initial' && around) params.set('aroundSeq', String(around))
    if (direction === 'earlier' && previous.prev) params.set('before', previous.prev)
    if (direction === 'later') params.set('after', (previous.next ?? previous.through)!)
    setFailed(null)
    setLoading(true)
    try {
      const response = await fetch(conversationUrl(sessionId, params.toString(), true), { signal: controller.signal })
      if (!response.ok) throw new Error('Missing activity')
      const next: Details = { ...empty, ...await response.json() }
      if (controller.signal.aborted) return
      if (direction === 'initial') {
        if (!around && previous === empty) prepareRef.current()
        setPage(next)
      } else if (direction === 'earlier') {
        setPage({ ...previous, prev: next.prev, messages: [...next.messages, ...previous.messages], steps: [...next.steps, ...previous.steps] })
      } else {
        const steps = new Map(previous.steps.map(step => [step.key, step]))
        for (const step of next.steps) steps.set(step.key, step)
        setPage({ ...next, prev: previous.prev, through: next.through ?? previous.through,
          messages: [...previous.messages, ...next.messages], steps: [...steps.values()] })
      }
    } catch {
      if (!controller.signal.aborted) setFailed(direction)
    } finally {
      if (request.current === controller) { request.current = null; setLoading(false) }
    }
  }, [sessionId, key, query, version, around])
  useEffect(() => {
    setFailed(null)
    setLoading(false)
    if (expanded) void read('initial', displayed.current)
    else setPage(empty)
    return () => { request.current?.abort(); request.current = null }
  }, [expanded, read])
  useEffect(() => {
    if (!expanded || loading || failed || page === empty || page.next || page.throughSeq >= lastSeq) return
    if (page.through) void read('later', page)
  }, [expanded, loading, failed, lastSeq, page, read])
  // The outer gallery indexes parts by object identity. Match a tool image in this
  // separate HTTP response to the same source sequence and occurrence in its receipt.
  const attachments = row?.attachments
  const content = useMemo(() => {
    if (!row?.activity?.dynamic && page.steps.some(step => step.state === 'running')) {
      return { ...page, steps: page.steps.map(step => step.state === 'running' ? { ...step, state: 'unfinished' as const } : step) }
    }
    if (!attachments?.length) return page
    const sources = new Map(attachments.map(message => [message.__meta?.seq, message]))
    return { ...page, messages: page.messages.map(message => {
      const images = sources.get(message.__meta?.seq)?.parts.filter(part => part.toolUseId && (part.inlineData || part.inlineDataRef))
      if (!images?.length) return message
      let index = 0
      return { ...message, parts: message.parts.map(part => part.toolUseId && (part.inlineData || part.inlineDataRef)
        ? images[index++] ?? part : part) }
    }) }
  }, [page, attachments, row?.activity?.dynamic])
  return { page: content, loading, failed, load: (direction: Direction) => read(direction, page) }
}
