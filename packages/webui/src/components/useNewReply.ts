import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { conversationUrl } from './useConversationPages'
import { conversationQuery } from '../preparedChatHistory'
import { getMessageStableKey, modelReplyId } from '../chatViewportState'
import { hasConversationText } from './timelineRows'
import type { Message } from './chatShared'
import type { ConversationPage } from './conversationActivity'

/** The last message a reader had when they left the end, and the reply being written then. */
export interface ReadingBoundary { seq: number; replyId?: string }
/** The first new reply: its message, or the row key of one still being written. */
export type NewReply = { seq: number; key?: undefined } | { key: string; seq?: undefined }

const boundaries = new Map<string, ReadingBoundary>()
const SCAN_PAGE = '20'
const SCAN_DELAY_MS = 300

/**
 * The first reply among loaded rows after `boundary`. A phase says what a text is; `unsure` means an
 * earlier text has none, and only the server, which knows the whole request, can tell a reply from a
 * note beside tool calls.
 */
export function firstLoadedReply(messages: readonly Message[], draft: Message | null, boundary: ReadingBoundary): { reply: NewReply | null; unsure: boolean } {
  let unsure = false
  for (const message of messages) {
    const seq = message.__meta?.seq
    if (message.role !== 'model' || !seq || seq <= boundary.seq || message.__meta?.synthetic || message.__meta?.isCommandResponse) continue
    if (message.conversation && message.conversation.kind !== 'text') continue
    const replyId = modelReplyId(message)
    if (replyId && replyId === boundary.replyId) continue
    const texts = message.parts.filter(hasConversationText)
    if (texts.some(part => part.phase && part.phase !== 'commentary')) return { reply: { seq }, unsure }
    if (texts.some(part => !part.phase)) unsure = true
  }
  // A draft without a phase may turn out to be a note, so it counts once it is committed.
  if (draft && modelReplyId(draft) !== boundary.replyId && draft.parts.some(part => hasConversationText(part) && part.phase && part.phase !== 'commentary'))
    return { reply: { key: getMessageStableKey(draft, 0) }, unsure }
  return { reply: null, unsure }
}

/**
 * The first reply that arrived since the reader left the end of a conversation. It stays over a visit
 * to another Session, and is over once the reader sees its beginning, returns to the end or sends.
 */
export function useNewReply({ enabled, sessionId, requestId, latestSeq, loadedToEnd, messages, draft, isFollowing, isBeginningVisible }: {
  enabled: boolean
  sessionId: string
  requestId: string
  /** The latest message the page knows of, loaded or not; 0 until the conversation is there. */
  latestSeq: number
  loadedToEnd: boolean
  messages: readonly Message[]
  draft: Message | null
  isFollowing: () => boolean
  isBeginningVisible: (reply: NewReply) => boolean
}): { reply: NewReply | null; finish: () => void; check: () => void } {
  const [state, setState] = useState<{ sessionId: string; boundary: ReadingBoundary } | null>(null)
  const boundary = enabled && state?.sessionId === sessionId ? state.boundary : null
  const [scanned, setScanned] = useState<{ boundary: ReadingBoundary; seq: number } | null>(null)
  const loaded = useMemo(() => boundary ? firstLoadedReply(messages, draft, boundary) : null, [boundary, draft, messages])
  const found = boundary && scanned?.boundary === boundary ? scanned.seq : undefined
  const reply = useMemo<NewReply | null>(() => found !== undefined && !(loaded?.reply?.seq !== undefined && loaded.reply.seq < found) ? { seq: found } : loaded?.reply ?? null,
    [found, loaded])

  const current = (): ReadingBoundary => ({ seq: latestSeq, replyId: draft?.parts.some(hasConversationText) ? modelReplyId(draft) : undefined })
  const currentRef = useRef(current)
  currentRef.current = current
  const finish = useCallback(() => {
    if (!boundaries.has(sessionId)) return
    const next = currentRef.current()
    boundaries.set(sessionId, next)
    setState({ sessionId, boundary: next })
  }, [sessionId])
  const check = useCallback(() => { if (reply && isBeginningVisible(reply)) finish() }, [finish, isBeginningVisible, reply])

  useLayoutEffect(() => {
    if (!enabled || !latestSeq) return
    if (isFollowing()) {
      boundaries.delete(sessionId)
      if (state) setState(null)
      return
    }
    const known = boundaries.get(sessionId)
    const next = known ?? current()
    if (!known) boundaries.set(sessionId, next)
    if (state?.sessionId !== sessionId || state.boundary !== next) setState({ sessionId, boundary: next })
    else check()
  })

  // What the loaded rows leave open: texts without a phase, and messages that aren't loaded.
  const needsScan = !!boundary && !reply && latestSeq > boundary.seq && (!loadedToEnd || !!loaded?.unsure)
  const scanRef = useRef<{ boundary: ReadingBoundary; through: number; done: number; wanted: number; running: boolean } | null>(null)
  const requestIdRef = useRef(requestId)
  requestIdRef.current = requestId
  useEffect(() => {
    if (!needsScan || !boundary) return
    if (scanRef.current?.boundary !== boundary) scanRef.current = { boundary, through: boundary.seq, done: 0, wanted: 0, running: false }
    const scan = scanRef.current
    scan.wanted = latestSeq
    if (scan.running || scan.done >= latestSeq) return
    scan.running = true
    void (async () => {
      while (scanRef.current === scan && scan.done < scan.wanted) {
        await new Promise(resolve => setTimeout(resolve, SCAN_DELAY_MS))
        if (scanRef.current !== scan) return
        const wanted = scan.wanted
        const params = new URLSearchParams(conversationQuery(false, false, false))
        params.set('limit', SCAN_PAGE)
        params.set('aroundSeq', String(Math.max(1, scan.through)))
        for (;;) {
          const response = await fetch(conversationUrl(requestIdRef.current, params.toString()))
          if (!response.ok) throw new Error('Conversation unavailable')
          const page = await response.json() as ConversationPage & { next?: string }
          if (scanRef.current !== scan) return
          const first = page.rows.find(row => row.kind === 'text' && row.seq > boundary.seq
            && !(boundary.replyId && row.message && modelReplyId(row.message) === boundary.replyId))
          if (first) { setScanned({ boundary, seq: first.seq }); return }
          scan.through = Math.max(scan.through, page.rows.at(-1)?.seq ?? 0)
          if (!page.hasLater || !page.next) break
          params.delete('aroundSeq')
          params.set('after', page.next)
          params.set('version', String(page.historyVersion))
        }
        scan.done = wanted
      }
    })().catch(() => { /* The next message asks again. */ }).finally(() => { scan.running = false })
  }, [boundary, latestSeq, needsScan])
  useEffect(() => () => { scanRef.current = null }, [sessionId])

  return { reply, finish, check }
}
