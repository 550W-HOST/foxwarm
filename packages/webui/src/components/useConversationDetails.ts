import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { DisplayPosition } from './conversationActivity'
import type { PlainActivityStep } from './plainActivity'
import type { Message } from './chatShared'
import { getMessageStableKey } from '../chatViewportState'
import { conversationUrl } from './useConversationPages'

type Direction = 'initial' | 'earlier' | 'later'
type Batch = { messages: Message[]; steps: PlainActivityStep[]; prev?: string; next?: string; through?: string; throughSeq: number }
const empty: Batch = { messages: [], steps: [], throughSeq: 0 }

function join(batches: Batch[]): Batch {
  const end = batches.at(-1)
  if (!end) return empty
  const steps = new Map<string, PlainActivityStep>()
  for (const batch of batches) for (const step of batch.steps) steps.set(step.key, step)
  return { ...end, prev: batches[0].prev, messages: batches.flatMap(batch => batch.messages), steps: [...steps.values()] }
}

/** Protect the reader’s batch. Chat settles its held element after the new layout. */
function readingPlace(root: HTMLElement | null, draft = false) {
  const scroller = root?.closest<HTMLElement>('.foxwarm-chat-messages')
  if (!root || !scroller) return
  const box = scroller.getBoundingClientRect()
  const selection = window.getSelection()
  const protectedSeqs = new Set<number>()
  for (const item of root.querySelectorAll<HTMLElement>('[data-detail-seq]')) {
    const rect = item.getBoundingClientRect()
    const visible = rect.bottom > box.top && rect.top < box.bottom
    if (visible || item.contains(document.activeElement) || selection && !selection.isCollapsed && selection.containsNode(item, true))
      protectedSeqs.add(Number(item.dataset.detailSeq))
  }
  // What follows the last loaded step is a draft; a reader in it has reached the end too.
  const last = [...root.querySelectorAll('[data-detail-seq]')].at(-1)
  const end = draft ? last?.getBoundingClientRect().bottom ?? box.top : root.getBoundingClientRect().bottom
  return { protectedSeqs, atEnd: end <= box.bottom + 100 }
}

/** Only an open disclosure holds technical messages. Its cursor and lifetime are independent of outer pages. */
export function useConversationDetails(sessionId: string, row: DisplayPosition | undefined, expanded: boolean,
  prepare: () => void, root: RefObject<HTMLDivElement>, draft: Message | undefined, around?: number) {
  const [batches, setBatches] = useState<Batch[]>([])
  const page = useMemo(() => join(batches), [batches])
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState<Direction | null>(null)
  const request = useRef<AbortController | null>(null)
  const { key = '', query, version, lastSeq = 0 } = row ?? {}
  const prepareRef = useRef(prepare)
  prepareRef.current = prepare
  const displayed = useRef(page)
  displayed.current = page
  // A committed draft stays until its own row is among the details, also when the next one has
  // started: without it the text being read would be gone in between, and the scroll position
  // with it. A draft that ended without a commit goes at once.
  const drafts = useRef<Array<{ message: Message; key: string; lastSeq: number }>>([])
  const draftKey = draft && getMessageStableKey(draft, 0)
  if (draft) {
    const known = drafts.current.find(item => item.key === draftKey)
    if (known) known.message = draft
    else drafts.current.push({ message: draft, key: draftKey!, lastSeq })
  }
  if (drafts.current.length) {
    const arrived = new Set(page.messages.map(message => getMessageStableKey(message, 0)))
    drafts.current = drafts.current.filter(item => !arrived.has(item.key)
      && (item.key === draftKey || expanded && item.lastSeq < lastSeq && page.throughSeq < lastSeq))
  }
  const loadingEarlier = useRef(false)
  const read = useCallback(async (direction: Direction, previous: Batch) => {
    if (request.current) return
    const controller = request.current = new AbortController()
    const params = new URLSearchParams(query)
    params.set('version', String(version))
    params.set('row', key)
    // An options change or rewrite reopens the disclosure at the step in view.
    const viewport = root.current?.closest('.foxwarm-chat-messages')?.getBoundingClientRect()
    const reading = direction === 'initial' && previous !== empty && viewport && root.current
      ? Array.from(root.current.querySelectorAll<HTMLElement>('[data-detail-seq]')).find(item => {
        const rect = item.getBoundingClientRect()
        return rect.bottom > viewport.top && rect.top < viewport.bottom && rect.height > 0
      }) : undefined
    const anchor = around ?? Number(reading?.dataset.detailSeq)
    if (direction === 'initial' && anchor) params.set('aroundSeq', String(anchor))
    if (direction === 'earlier' && previous.prev) params.set('before', previous.prev)
    if (direction === 'later') params.set('after', (previous.next ?? previous.through)!)
    setFailed(null)
    setLoading(true)
    try {
      const fetchPage = () => fetch(conversationUrl(sessionId, params.toString(), true), { signal: controller.signal })
      let response = await fetchPage()
      if (response.status === 409 && reading && !around) {
        params.delete('aroundSeq')
        response = await fetchPage()
      }
      if (!response.ok) throw new Error('Missing activity')
      const next: Batch = { ...empty, ...await response.json() }
      if (controller.signal.aborted) return
      if (direction === 'initial') {
        if (!around && previous === empty) prepareRef.current()
        setBatches([next])
      } else {
        loadingEarlier.current = direction === 'earlier'
        setBatches(current => {
          if (direction === 'earlier') return [next, ...current]
          const last = current.at(-1)!
          // Small live appends form one page. A late receipt updates its call by key.
          if (!last.next && last.messages.length + last.steps.length + next.messages.length + next.steps.length <= 40)
            return [...current.slice(0, -1), { ...join([last, next]), through: next.through ?? last.through }]
          return [...current, next]
        })
      }
    } catch {
      if (!controller.signal.aborted) setFailed(direction)
    } finally {
      if (request.current === controller) { request.current = null; setLoading(false) }
    }
  }, [sessionId, key, query, version, around, root])
  useEffect(() => {
    setFailed(null)
    setLoading(false)
    if (expanded) void read('initial', displayed.current)
    else if (displayed.current !== empty) setBatches([])
    return () => { request.current?.abort(); request.current = null }
  }, [expanded, read])
  useEffect(() => {
    if (!expanded || loading || failed || !page.through || page.next || page.throughSeq >= lastSeq) return
    if (readingPlace(root.current, drafts.current.length > 0)?.atEnd === false) {
      setBatches(current => [...current.slice(0, -1), { ...current.at(-1)!, next: page.through }])
    } else void read('later', page)
  }, [expanded, loading, failed, lastSeq, page, read, root])
  useEffect(() => {
    if (!expanded || loading || batches.length <= 3) return
    const scroller = root.current?.closest('.foxwarm-chat-messages')
    if (!scroller) return
    let timer: number
    const release = () => {
      const place = readingPlace(root.current)
      if (!place || request.current) return
      const protectedBatch = (batch: Batch) => batch.messages.some(message => place.protectedSeqs.has(message.__meta?.seq ?? 0))
        || batch.steps.some(step => place.protectedSeqs.has(step.seq))
      const first = batches[0], last = batches.at(-1)!
      if (!loadingEarlier.current && !protectedBatch(first)) {
        setBatches(batches.slice(1))
      } else if (loadingEarlier.current && !protectedBatch(last)) {
        const retained = batches.slice(0, -1)
        const edge = retained.at(-1)!
        retained[retained.length - 1] = { ...edge, next: edge.through }
        setBatches(retained)
      }
    }
    const schedule = () => { window.clearTimeout(timer); timer = window.setTimeout(release, 180) }
    schedule()
    scroller.addEventListener('scroll', schedule)
    return () => { window.clearTimeout(timer); scroller.removeEventListener('scroll', schedule) }
  }, [batches, expanded, loading, root])
  // Tool images refer to the same gallery entries as their outer receipt.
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
  return { page: content, drafts: page.next ? [] : drafts.current.map(item => item.message), loading, failed, load: (direction: Direction) => read(direction, page) }
}
