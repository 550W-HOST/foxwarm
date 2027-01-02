import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { conversationUrl } from './useConversationPages'
import { conversationQuery } from '../preparedChatHistory'
import { getMessageStableKey, getReadingBoundary, modelReplyId, setReadingBoundary, type ReadingBoundary } from '../chatViewportState'
import { hasConversationText } from './timelineRows'
import type { Message } from './chatShared'
import type { ConversationPage } from './conversationActivity'

/** The first new reply: its message, or the row key of one still being written. */
export type NewReply = { seq: number; key?: undefined } | { key: string; seq?: undefined }

const SCAN_PAGE = '20'
const SCAN_DELAY_MS = 300

/**
 * The first reply among loaded rows after `boundary`. A phase says what a text is. Through `unsure`
 * an earlier reply is possible: a text there has no phase, and only the server, which knows the whole
 * request, can tell a reply from a note beside tool calls, or the rows after the boundary aren't loaded.
 */
export function firstLoadedReply(messages: readonly Message[], draft: Message | null, boundary: ReadingBoundary): { reply: NewReply | null; unsure: number } {
  const start = messages.find(message => message.__meta?.seq && !message.__meta.synthetic)?.__meta?.seq ?? 0
  let unsure = start > boundary.seq + 1 ? start : 0
  for (const message of messages) {
    const seq = message.__meta?.seq
    if (message.role !== 'model' || !seq || seq <= boundary.seq || message.__meta?.synthetic || message.__meta?.isCommandResponse) continue
    if (message.conversation && message.conversation.kind !== 'text') continue
    const replyId = modelReplyId(message)
    if (replyId && replyId === boundary.replyId) continue
    const texts = message.parts.filter(hasConversationText)
    if (texts.some(part => part.phase && part.phase !== 'commentary')) return { reply: { seq }, unsure }
    if (texts.some(part => !part.phase)) unsure = seq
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
  /**
   * What the server said: the first reply, if any, among the messages up to `through`. It couldn't be
   * asked about those up to `failed`, so the loaded rows decide there until the next message.
   */
  const [scanned, setScanned] = useState<{ boundary: ReadingBoundary; through: number; failed?: number; seq?: number } | null>(null)
  const loaded = useMemo(() => boundary ? firstLoadedReply(messages, draft, boundary) : null, [boundary, draft, messages])
  const { seq: found, through = 0, failed = 0 } = boundary && scanned?.boundary === boundary ? scanned : { seq: undefined }
  // An earlier text that may be the first reply is settled before a later one is offered.
  const settled = !loaded || loaded.unsure <= through
  const local = loaded?.reply && (settled || loaded.reply.seq !== undefined && loaded.reply.seq <= failed) ? loaded.reply : null
  const reply = useMemo<NewReply | null>(() => found !== undefined ? { seq: found } : local, [found, local])

  const current = (): ReadingBoundary => ({ seq: latestSeq, replyId: draft?.parts.some(hasConversationText) ? modelReplyId(draft) : undefined })
  const currentRef = useRef(current)
  currentRef.current = current
  const finish = useCallback(() => {
    if (!getReadingBoundary(sessionId)) return
    const next = currentRef.current()
    setReadingBoundary(sessionId, next)
    setState({ sessionId, boundary: next })
  }, [sessionId])
  const check = useCallback(() => { if (reply && isBeginningVisible(reply)) finish() }, [finish, isBeginningVisible, reply])

  useLayoutEffect(() => {
    if (!enabled || !latestSeq) return
    if (isFollowing()) {
      if (getReadingBoundary(sessionId)) setReadingBoundary(sessionId, null)
      if (state) setState(null)
      return
    }
    const known = getReadingBoundary(sessionId)
    const next = known ?? current()
    if (!known) setReadingBoundary(sessionId, next)
    if (state?.sessionId !== sessionId || state.boundary !== next) setState({ sessionId, boundary: next })
    else check()
  })

  // What the loaded rows leave open: texts without a phase, and messages that aren't loaded.
  const needsScan = !!boundary && found === undefined && latestSeq > boundary.seq && (!settled || !loadedToEnd && !loaded?.reply)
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
        scan.done = wanted
        const params = new URLSearchParams(conversationQuery(false, false, false))
        params.set('limit', SCAN_PAGE)
        params.set('aroundSeq', String(Math.max(1, scan.through)))
        try {
          for (;;) {
            const response = await fetch(conversationUrl(requestIdRef.current, params.toString()))
            if (!response.ok) throw new Error('Conversation unavailable')
            const page = await response.json() as ConversationPage & { next?: string }
            if (scanRef.current !== scan) return
            const first = page.rows.find(row => row.kind === 'text' && row.seq > boundary.seq
              && !(boundary.replyId && row.message && modelReplyId(row.message) === boundary.replyId))
            if (first) { setScanned({ boundary, through: first.seq, seq: first.seq }); return }
            scan.through = Math.max(scan.through, page.rows.at(-1)?.seq ?? 0)
            if (!page.hasLater || !page.next) break
            params.delete('aroundSeq')
            params.set('after', page.next)
            params.set('version', String(page.historyVersion))
          }
          setScanned({ boundary, through: wanted })
        } catch {
          if (scanRef.current !== scan) return
          // What the loaded rows say is better than nothing. The next message asks again.
          setScanned(known => ({ boundary, through: known?.boundary === boundary ? known.through : 0, failed: wanted }))
        }
      }
    })().finally(() => { scan.running = false })
  }, [boundary, latestSeq, needsScan])
  useEffect(() => () => { scanRef.current = null }, [sessionId])

  return { reply, finish, check }
}
