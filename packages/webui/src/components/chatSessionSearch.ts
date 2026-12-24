import { getImageGenerationNotice, getSessionNotice } from '../sessionNotices'
import type { TimelineView } from '../chatPreferences'
import type { Message } from './chatShared'
import { formatStructuredSystemText, isInternalTimelineMessage, getLlmErrorMessageDetails, getSystemMessagePreviewDescriptor, isSystemLikeText, renderAssistantMarkdownSegments, renderMarkdownSegments } from './chatShared'
import { isCommittedHistoryMessage } from '../chatHistoryState'
import { getContextBlockMetaFromMessage, getContextBlockSummaryText } from './ContextBlockCard'
import { getGroupedToolEntries, getToolCallSearchText, getToolResponseSearchText } from './ToolTimelineItems'
import { buildTimelineRows } from './timelineRows'
import { splitCommitMarkers } from '../commitMarker'
import { parseUserTextSegments } from '../messageQuote'
import { qqGroupContextText } from './userMessageSource'
import { findAttachmentCorrelations, getConversationUserPartText, getPartDisplayText, stripGeneratedDescriptorLines } from './ChatTimeline'
import { getReasoningText, isReasoningPart } from './reasoningParts'

export type SearchSurface = 'user' | 'pasted' | 'system' | 'model' | 'reasoning' | 'ctx' | 'call' | 'response' | 'communication'
export interface SearchField {
  rowKey: string
  groupKey?: string
  sourceIndex: number
  groupStartIndex?: number
  surface: SearchSurface
  partIndex: number
  toolIndex?: number
  responseIndex?: number
  pastedIndex?: number
  text: string
}
export interface SessionSearchMatch extends SearchField {
  id: string
  offset: number
  ordinal: number
  query: string
}

// Rendered Markdown text, not Markdown syntax or the source of non-text special blocks.
const htmlText = (html: string): string => {
  const body = new DOMParser().parseFromString(html, 'text/html').body
  body.querySelectorAll('[data-search-exclude]').forEach(element => element.remove())
  return body.textContent || ''
}
const markdownText = (text: string, assistant: boolean, citations = true): string => (
  (assistant ? renderAssistantMarkdownSegments(text, { enabled: true }, citations ? undefined : false) : renderMarkdownSegments(text))
    .map(segment => segment.kind === 'html' ? htmlText(segment.html) : '\u0000')
    .join('\u0000')
)
const assistantText = (text: string): string => splitCommitMarkers(text).map(segment => (
  segment.kind === 'markdown' ? markdownText(segment.text, true) : segment.kind === 'invalid' ? segment.raw : '\u0000'
)).join('\u0000')

// RegExp match.index stays in the original string's UTF-16 offsets even when
// lowercasing an earlier character would have changed its length.
const literalOccurrences = (text: string, query: string): Array<{ offset: number; length: number }> => {
  if (!query) return []
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  return [...text.matchAll(pattern)].map(match => ({ offset: match.index, length: match[0].length }))
}

/** Only called while Search is open; recompute on committed history changes, not on each keystroke. */
export function projectSessionSearchFields(messages: Message[], timelineView: TimelineView, currentHistoryMessages: readonly Message[] = messages, display: { showInterAgentMessages?: boolean; showCommentary?: boolean } = {}): SearchField[] {
  const committed: Message[] = []
  const sourceIndices = new Map<Message, number>()
  messages.forEach((message, index) => {
    if (!isCommittedHistoryMessage(message) || message.__meta?.synthetic || (timelineView === 'conversation' && isInternalTimelineMessage(message))) return
    committed.push(message)
    sourceIndices.set(message, index)
  })
  const input = { ...display, messages: committed, isMobile: false, timelineView, showUsageBadge: false, showTimeDividers: false, nestedDepth: 0, historyMessages: messages, currentHistoryMessages, expandedGroupKeys: new Set<string>() }
  const initial = buildTimelineRows(input, null)
  // The normal collapsed render omits whole Event/Goal/Task reminder rows inside groups.
  // Reuse the same row builder in data-only expanded mode so their own row/group keys survive.
  const groupKeys = new Set(initial.rows.filter(row => row.group?.summaryItems.length && !row.group.keepExpanded).map(row => row.group!.key))
  const rows = timelineView !== 'conversation' && groupKeys.size
    ? buildTimelineRows({ ...input, expandedGroupKeys: groupKeys }, initial.cache).rows
    : initial.rows
  const groupStarts = new Map<string, number>()
  rows.forEach(row => {
    if (row.group && !groupStarts.has(row.group.key)) groupStarts.set(row.group.key, sourceIndices.get(row.msg)!)
  })
  const fields: SearchField[] = []
  for (const row of rows) {
    if (row.activity?.preview) {
      const preview = row.activity.preview
      const source = row.activity.sources?.find(message => message.__meta === preview.message.__meta)
      fields.push({ rowKey: row.key, sourceIndex: sourceIndices.get(source || preview.message) ?? sourceIndices.get(row.msg)!, surface: 'model', partIndex: preview.partIndex, text: assistantText(preview.message.parts[preview.partIndex].text || '') })
    }
    if (row.activity || timelineView === 'conversation' && getLlmErrorMessageDetails(row.msg) && !getSessionNotice(row.msg)) continue
    const { msg, key: rowKey } = row
    const groupKey = row.group?.key
    const sourceIndex = sourceIndices.get(msg)!
    const add = (surface: SearchSurface, partIndex: number, text: string, toolIndex?: number, responseIndex?: number, pastedIndex?: number) => {
      if (text.trim()) fields.push({ rowKey, groupKey, sourceIndex, groupStartIndex: groupKey ? groupStarts.get(groupKey) : undefined, surface, partIndex, ...(toolIndex !== undefined ? { toolIndex } : {}), ...(responseIndex !== undefined ? { responseIndex } : {}), ...(pastedIndex !== undefined ? { pastedIndex } : {}), text })
    }
    if (row.communication) { add('communication', 0, markdownText(row.communication.message, true, false)); continue }
    const notice = getSessionNotice(msg)
    if (notice) { add('system', 0, [notice.title, notice.summary, notice.details || ''].join('\u0000')); continue }
    if (row.systemLikeMessage) {
      const descriptor = getSystemMessagePreviewDescriptor(msg)
      const body = descriptor.bodyText || msg.parts.map(part => part.system ? formatStructuredSystemText(part.system) : part.text || '').filter(Boolean).join('\n')
      add('system', 0, body.split('\n').filter(line => !isSystemLikeText(line)).join('\n'))
      continue
    }
    if (msg.role === 'user') {
      const attachmentCorrelations = findAttachmentCorrelations(msg.parts)
      msg.parts.forEach((part, index) => {
        const context = qqGroupContextText(msg.parts, part.text)
        if (context !== null) { add('user', index, context); return }
        const conversationText = row.literalUserText === undefined ? undefined : getConversationUserPartText(part, row.literalUserText)
        const text = stripGeneratedDescriptorLines(conversationText?.text ?? getPartDisplayText(part), attachmentCorrelations)
        // Pasted content is opaque: metadata-looking tags inside it are literal visible text.
        const segments = parseUserTextSegments(text).map(segment => segment.kind === 'text' && !conversationText?.literalText
          ? { kind: 'text' as const, text: segment.text.replace(/<\/?(?:foxwarm-system|foxwarm-message)\b[^>]*>/gi, '') }
          : segment)
        add('user', index, segments.map(segment => segment.kind === 'text'
          ? segment.text.replace(/<attachment-ref\s+ref="(attachment[1-9]\d*)"\s*\/>/g, (tag, ref: string) => attachmentCorrelations.has(ref) ? '\u0000' : tag)
          // A quote's excerpt is on screen at its place in the message.
          : segment.kind === 'quote' ? segment.text : '\u0000').join('\u0000'))
        let pastedIndex = 0
        for (const segment of segments) {
          if (segment.kind === 'pasted-text') add('pasted', index, segment.text, undefined, undefined, pastedIndex++)
        }
      })
      continue
    }
    const ctxIndex = msg.role === 'model' && getContextBlockMetaFromMessage(msg)
      ? msg.parts.findIndex(part => typeof part.text === 'string' && part.text.trim()) : -1
    msg.parts.forEach((part, index) => {
      if (row.conversationPartIndex !== undefined && index !== row.conversationPartIndex) return
      const imageFailure = msg.role === 'model' ? getImageGenerationNotice(part) : null
      if (imageFailure) {
        add('model', index, [imageFailure.title + ': ' + imageFailure.summary, imageFailure.details || ''].join('\u0000'))
        return
      }
      if (timelineView !== 'conversation' && isReasoningPart(part)) add('reasoning', index, markdownText(getReasoningText(part), false))
      if (!row.conversationImageOnly && msg.role === 'model' && part.text && (timelineView !== 'conversation' || (!part.toolUseId && !part.functionResponse))) {
        add(index === ctxIndex ? 'ctx' : 'model', index,
          index === ctxIndex ? markdownText(getContextBlockSummaryText(part.text), false) : assistantText(part.text))
      }
    })
    if (timelineView === 'conversation') continue
    if (row.pairedToolResponse) {
      getGroupedToolEntries(msg, row.pairedToolResponse, rowKey).forEach((entry, toolIndex) => {
        if (entry.call) add('call', toolIndex, getToolCallSearchText(entry.call), toolIndex)
        entry.responses.forEach((response, responseIndex) => add('response', responseIndex, getToolResponseSearchText(response, entry.call), toolIndex, responseIndex))
      })
    } else {
      msg.parts.flatMap(part => part.functionCall ? [part.functionCall] : []).forEach((call, index) => {
        add('call', index, getToolCallSearchText(call), index)
      })
    }
    if (!row.pairedToolResponse && (msg.role === 'tool' || msg.role === 'model')) {
      msg.parts.flatMap(part => part.functionResponse ? [part.functionResponse] : []).forEach((response, index) => {
        add('response', index, getToolResponseSearchText(response), index, 0)
      })
    }
  }
  return fields
}

export function findSessionSearchMatches(fields: readonly SearchField[], query: string): SessionSearchMatch[] {
  if (!query) return []
  const matches: SessionSearchMatch[] = []
  fields.forEach(field => {
    literalOccurrences(field.text, query).forEach(({ offset }, ordinal) => {
      matches.push({ ...field, id: `${field.rowKey}:${field.surface}:${field.partIndex}:${field.toolIndex ?? ''}:${field.responseIndex ?? ''}:${field.pastedIndex ?? ''}:${offset}`, offset, ordinal, query })
    })
  })
  return matches
}

/** DOM Ranges of the matches in a surface, across syntax/Markdown spans and without changing any
 * React-managed text nodes: all of them, or only the one at `ordinal`. The surface is walked and
 * matched once, so the cost doesn't multiply with the number of matches. */
export function findRenderedMatchRanges(surface: Element, query: string, ordinal?: number): Range[] {
  const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT)
  const nodes: Array<{ node: Text; end: number }> = []
  const texts: string[] = []
  let length = 0
  let node: Node | null
  while ((node = walker.nextNode())) {
    if (node.parentElement?.closest('[data-search-exclude]')) continue
    const text = node.textContent || ''
    texts.push(text)
    length += text.length
    nodes.push({ node: node as Text, end: length })
  }
  const found = literalOccurrences(texts.join(''), query)
  const ranges: Range[] = []
  // Matches come in text order, so both edges only move forward through the nodes. A start
  // exactly at a boundary belongs to the following included node, an end to the one before:
  // otherwise the Range would span excluded DOM between them.
  let first = 0
  let last = 0
  for (const match of ordinal === undefined ? found : found.slice(ordinal, ordinal + 1)) {
    const end = match.offset + match.length
    while (nodes[first].end <= match.offset) first += 1
    while (nodes[last].end < end) last += 1
    const range = document.createRange()
    range.setStart(nodes[first].node, match.offset - nodes[first].end + nodes[first].node.length)
    range.setEnd(nodes[last].node, end - nodes[last].end + nodes[last].node.length)
    ranges.push(range)
  }
  return ranges
}

export function findSearchSurface(timeline: Element, match: SessionSearchMatch): Element | null {
  const rows = timeline.querySelectorAll<HTMLElement>('[data-search-row]')
  for (const candidate of rows) {
    if (candidate.dataset.searchRow !== match.rowKey) continue
    // A readable Conversation preview moves into its native message surface when the process opens.
    const row = candidate.dataset.searchMessageKey
      ? [...candidate.querySelectorAll<HTMLElement>('[data-search-row]')].find(element => element.dataset.searchRow === candidate.dataset.searchMessageKey)
      : candidate
    if (!row) continue
    const cards = match.toolIndex === undefined
      ? [row]
      : [...row.querySelectorAll<HTMLElement>('[data-search-tool-index]')].filter(card => card.dataset.searchToolIndex === String(match.toolIndex))
    for (const card of cards) {
      const surfaces = card.querySelectorAll<HTMLElement>('[data-search-surface]')
      for (const surface of surfaces) {
        if (surface.dataset.searchSurface !== match.surface) continue
        if (match.surface === 'pasted' && surface.dataset.searchPastedIndex !== String(match.pastedIndex)) continue
        if (match.surface === 'response') {
          if (surface.dataset.searchResponseIndex === String(match.responseIndex)) return surface
        } else if (match.surface === 'system' || match.surface === 'call' || surface.dataset.searchPartIndex === String(match.partIndex)) {
          return surface
        }
      }
    }
  }
  return null
}
