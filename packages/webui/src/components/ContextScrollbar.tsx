import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { CONTEXT_SCROLLBAR_ANCHOR_SELECTOR } from '../chatViewportState'
import { writeContextScrollbarSettings, type ContextScrollbarSettings } from '../contextScrollbarSettings'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import {
  buildContextScrollbarSegments,
  buildContextScrollbarScaleSegments,
  findContextScrollbarSegmentAt,
  getContextScrollbarContextUsage,
  getContextScrollbarLegendStats,
  interpolateContextScrollbarBoundary,
  type ContextScrollbarSegment,
  type ContextScrollbarVerticalScale,
} from './contextScrollbarModel'
import type { Message } from './chatShared'
import type { MemorySize } from './useChatConversationSync'
import { useI18n } from '../i18n/react'
import { formatCount } from '../i18n/format'
import { getConversationTurn } from '../conversationTurns'
import { getContextScrollbarAnchorKey } from '../chatViewportState'

type ContextScrollbarProps = {
  settings: ContextScrollbarSettings
  messages: Message[]
  contextMessages?: Message[]
  persistentMemorySnapshot?: Message | null
  memorySize?: MemorySize | null
  contextLimit: number | null | undefined
  historyComplete?: boolean
  containerId: string
  containerRef: RefObject<HTMLDivElement>
  timelineRef: RefObject<HTMLDivElement>
  onNavigate: (anchorKey: string, fraction: number) => void
}

type ViewportRange = { top: number; bottom: number } | null
type TimelineAnchorGeometry = { key: string; top: number; bottom: number }

const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, value))
// A short logical span still draws a grabbable thumb. Hit-testing, the grabbed position and the
// drag solution use this drawn thumb, so the point under the pointer is the point that stays there.
const MIN_THUMB_HEIGHT_PX = 12
const minThumbFraction = (trackHeight: number) => MIN_THUMB_HEIGHT_PX / Math.max(1, trackHeight)
const formatTooltipValue = (tokens: number, percentage: number) => `${(tokens / 1000).toFixed(1)}K (${percentage.toFixed(0)}%)`
const legendLabels = {
  snapshot: 'contextScrollbar.legend.snapshot',
  system: 'contextScrollbar.legend.system',
  tools: 'contextScrollbar.legend.tools',
  user: 'contextScrollbar.legend.user',
  reasoning: 'contextScrollbar.legend.reasoning',
  model: 'contextScrollbar.legend.model',
  free: 'contextScrollbar.legend.free',
} as const
const verticalScaleLabels = {
  tokens: 'contextScrollbar.scale.tokens',
  'tokens-logarithmic': 'contextScrollbar.scale.tokensLogarithmic',
  'rendered-height': 'contextScrollbar.scale.renderedHeight',
} as const satisfies Record<ContextScrollbarVerticalScale, string>
const VERTICAL_SCALE_STORAGE_KEY = 'foxwarm.contextScrollbar.verticalScale'

const getBoundaryToken = (segments: ContextScrollbarSegment[], timeline: HTMLElement, viewportY: number): number | null => {
  const anchors = Array.from(timeline.querySelectorAll<HTMLElement>(CONTEXT_SCROLLBAR_ANCHOR_SELECTOR))
  const anchor = anchors.find(element => {
    const rect = element.getBoundingClientRect()
    return rect.bottom > viewportY
  }) || anchors[anchors.length - 1]
  if (!anchor) return null
  const rect = anchor.getBoundingClientRect()
  const key = anchor.getAttribute('data-context-scrollbar-anchor-key')
  if (!key || rect.height <= 0) return null
  return interpolateContextScrollbarBoundary(segments, key, clamp((viewportY - rect.top) / rect.height))
}

/**
 * Desktop context overview.  It deliberately reads the native scroll geometry
 * and asks Chat to perform scrolling; it never becomes a scroll container.
 */
const ContextScrollbar = memo(function ContextScrollbar({ settings, messages, contextMessages = messages, persistentMemorySnapshot, memorySize, contextLimit, historyComplete = true, containerId, containerRef, timelineRef, onNavigate }: ContextScrollbarProps) {
  const { t } = useI18n()
  const rawSegments = useMemo(() => buildContextScrollbarSegments(messages, persistentMemorySnapshot), [messages, persistentMemorySnapshot])
  const [verticalScale, setVerticalScale] = useState<ContextScrollbarVerticalScale>(() => {
    const value = window.localStorage.getItem(VERTICAL_SCALE_STORAGE_KEY)
    return value === 'tokens-logarithmic' || value === 'rendered-height' ? value : 'tokens'
  })
  const [measuredAnchorHeights, setMeasuredAnchorHeights] = useState<Record<string, number>>({})
  const [scaleMenu, setScaleMenu] = useState<{ x: number; y: number } | null>(null)
  const segments = useMemo(() => buildContextScrollbarScaleSegments(rawSegments, verticalScale, measuredAnchorHeights), [measuredAnchorHeights, rawSegments, verticalScale])
  const legendStats = useMemo(() => getContextScrollbarLegendStats(rawSegments), [rawSegments])
  // Context usage is shown in the usage label and legend; the track always maps
  // committed history onto its full height in every vertical scale.
  const contextUsage = useMemo(() => getContextScrollbarContextUsage(contextMessages, contextLimit), [contextLimit, contextMessages])
  const totalEstimatedTokens = segments[segments.length - 1]?.endTokens || 0
  const [viewportRange, setViewportRange] = useState<ViewportRange>(null)
  const [isDragging, setIsDragging] = useState(false)
  const frameRef = useRef<number | null>(null)
  const draggingRef = useRef(false)
  const dragThumbFractionRef = useRef(0.5)

  const selectVerticalScale = useCallback((next: ContextScrollbarVerticalScale) => {
    window.localStorage.setItem(VERTICAL_SCALE_STORAGE_KEY, next)
    setVerticalScale(next)
    setScaleMenu(null)
  }, [])
  const scaleMenuEntries = useMemo<ContextMenuEntry[]>(() => [
    { key: 'scale-header', type: 'header' as const, label: t('contextScrollbar.scale.header') },
    ...(Object.keys(verticalScaleLabels) as ContextScrollbarVerticalScale[]).map(scale => ({
      key: scale,
      label: t(verticalScaleLabels[scale]),
      checked: verticalScale === scale,
      selection: 'radio' as const,
      onSelect: () => selectVerticalScale(scale),
    })),
    { key: 'display-header', type: 'header' as const, label: t('contextScrollbar.display') },
    { key: 'show-scrollbar', label: t('contextScrollbar.showScrollbar'), checked: settings.showScrollbar, disabled: settings.showScrollbar && !settings.showMinimap, onSelect: () => writeContextScrollbarSettings({ ...settings, showScrollbar: !settings.showScrollbar }) },
    { key: 'show-minimap', label: t('contextScrollbar.showMinimap'), checked: settings.showMinimap, disabled: settings.showMinimap && !settings.showScrollbar, onSelect: () => writeContextScrollbarSettings({ ...settings, showMinimap: !settings.showMinimap }) },
  ], [selectVerticalScale, settings, verticalScale, t])

  const updateViewportRange = useCallback(() => {
    const container = containerRef.current
    const timeline = timelineRef.current
    if (!container || !timeline || totalEstimatedTokens <= 0) {
      setViewportRange(null)
      return
    }
    const viewport = container.getBoundingClientRect()
    const topToken = getBoundaryToken(segments, timeline, viewport.top)
    const bottomToken = getBoundaryToken(segments, timeline, viewport.bottom)
    if (topToken === null || bottomToken === null) {
      setViewportRange(null)
      return
    }
    const timelineAnchors = Array.from(timeline.querySelectorAll<HTMLElement>(CONTEXT_SCROLLBAR_ANCHOR_SELECTOR))
    const nextMeasuredHeights = timelineAnchors.reduce<Record<string, number>>((heights, anchor) => {
      const key = anchor.getAttribute('data-context-scrollbar-anchor-key')
      const height = anchor.getBoundingClientRect().height
      if (key && height > 0) heights[key] = height
      return heights
    }, {})
    setMeasuredAnchorHeights(current => {
      const keys = Object.keys(nextMeasuredHeights)
      return keys.length === Object.keys(current).length && keys.every(key => Math.abs((current[key] || 0) - nextMeasuredHeights[key]) < 0.5) ? current : nextMeasuredHeights
    })
    const lastAnchor = timelineAnchors[timelineAnchors.length - 1]
    const topPosition = clamp(topToken / totalEstimatedTokens)
    // Trailing composer/blank layout below the final row maps to the track end.
    const bottomPosition = lastAnchor && viewport.bottom > lastAnchor.getBoundingClientRect().bottom ? 1 : clamp(bottomToken / totalEstimatedTokens)
    setViewportRange({
      top: topPosition,
      bottom: Math.max(topPosition, bottomPosition),
    })
  }, [containerRef, segments, timelineRef, totalEstimatedTokens])

  const scheduleViewportUpdate = useCallback(() => {
    if (frameRef.current !== null) return
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null
      updateViewportRange()
    })
  }, [updateViewportRange])

  useEffect(() => {
    const container = containerRef.current
    const timeline = timelineRef.current
    if (!container || !timeline) return
    const observer = new ResizeObserver(scheduleViewportUpdate)
    observer.observe(timeline)
    observer.observe(container)
    container.addEventListener('scroll', scheduleViewportUpdate, { passive: true })
    window.addEventListener('resize', scheduleViewportUpdate)
    scheduleViewportUpdate()
    return () => {
      observer.disconnect()
      container.removeEventListener('scroll', scheduleViewportUpdate)
      window.removeEventListener('resize', scheduleViewportUpdate)
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [containerRef, scheduleViewportUpdate, timelineRef])

  const navigateAtClientY = useCallback((clientY: number, element: HTMLElement) => {
    if (totalEstimatedTokens <= 0) return
    const rect = element.getBoundingClientRect()
    const fraction = clamp((clientY - rect.top) / Math.max(1, rect.height))
    const estimatedPosition = fraction * totalEstimatedTokens
    const segment = findContextScrollbarSegmentAt(segments, estimatedPosition)
    if (!segment) return
    const anchorKey = segment.anchorKey
    if (!anchorKey) return
    const matching = segments.filter(candidate => candidate.anchorKey === anchorKey)
    const start = matching[0]?.startTokens ?? segment.startTokens
    const end = matching[matching.length - 1]?.endTokens ?? segment.endTokens
    onNavigate(anchorKey, segment.category === 'snapshot' ? 0 : (end > start ? (estimatedPosition - start) / (end - start) : 0))
  }, [onNavigate, segments, totalEstimatedTokens])

  const navigateToViewportTarget = useCallback((fraction: number, thumbFraction: number, element: HTMLElement) => {
    const container = containerRef.current
    const timeline = timelineRef.current
    const targetToken = clamp(fraction) * totalEstimatedTokens
    if (!container || !timeline || totalEstimatedTokens <= 0) {
      navigateAtClientY(element.getBoundingClientRect().top + clamp(fraction) * element.clientHeight, element)
      return
    }

    const containerRect = container.getBoundingClientRect()
    const anchors: TimelineAnchorGeometry[] = Array.from(timeline.querySelectorAll<HTMLElement>(CONTEXT_SCROLLBAR_ANCHOR_SELECTOR))
      .map(anchor => {
        const key = anchor.getAttribute('data-context-scrollbar-anchor-key')
        const rect = anchor.getBoundingClientRect()
        return key && rect.height > 0
          ? { key, top: rect.top - containerRect.top + container.scrollTop, bottom: rect.bottom - containerRect.top + container.scrollTop }
          : null
      })
      .filter((anchor): anchor is TimelineAnchorGeometry => anchor !== null)
    const measuredKeys = new Set(anchors.map(anchor => anchor.key))
    const fullyMeasured = segments.every(segment => !segment.anchorKey || measuredKeys.has(segment.anchorKey))
    if (!fullyMeasured) {
      // The requested target will cause Chat to expand its lazy timeline when
      // needed. Once rows exist, later direct gestures use the exact mapping.
      const viewportHeight = Math.max(minThumbFraction(element.clientHeight), (viewportRange?.bottom ?? 0) - (viewportRange?.top ?? 0))
      const topFraction = fraction - thumbFraction * viewportHeight
      navigateAtClientY(element.getBoundingClientRect().top + clamp(topFraction) * element.clientHeight, element)
      return
    }

    const tokenAtScrollTop = (scrollTop: number): number => {
      const contentY = scrollTop
      const anchor = anchors.find(candidate => candidate.bottom > contentY) || anchors[anchors.length - 1]
      if (!anchor) return 0
      const token = interpolateContextScrollbarBoundary(segments, anchor.key, clamp((contentY - anchor.top) / Math.max(1, anchor.bottom - anchor.top)))
      return token ?? 0
    }
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight)
    const minThumbTokens = minThumbFraction(element.clientHeight) * totalEstimatedTokens
    let low = 0
    let high = maxScrollTop
    // This is a pure DOM/token calculation: it samples the piecewise-linear
    // mapping before one native scroll, never scrolls repeatedly to converge.
    for (let iteration = 0; iteration < 22; iteration += 1) {
      const middle = (low + high) / 2
      const topToken = tokenAtScrollTop(middle)
      const bottomToken = tokenAtScrollTop(Math.min(maxScrollTop, middle + container.clientHeight))
      const value = topToken + thumbFraction * Math.max(minThumbTokens, bottomToken - topToken)
      if (value < targetToken) low = middle
      else high = middle
    }
    const targetScrollTop = (low + high) / 2
    const targetAnchor = anchors.find(anchor => anchor.bottom > targetScrollTop) || anchors[anchors.length - 1]
    if (!targetAnchor) return
    onNavigate(targetAnchor.key, clamp((targetScrollTop - targetAnchor.top) / Math.max(1, targetAnchor.bottom - targetAnchor.top)))
  }, [containerRef, navigateAtClientY, onNavigate, segments, timelineRef, totalEstimatedTokens, viewportRange])

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const rect = event.currentTarget.getBoundingClientRect()
    const position = clamp((event.clientY - rect.top) / Math.max(1, rect.height))
    const thumbSpan = viewportRange && Math.max(minThumbFraction(event.currentTarget.clientHeight), viewportRange.bottom - viewportRange.top)
    const insideViewport = viewportRange !== null && thumbSpan !== null && position >= viewportRange.top && position <= viewportRange.top + thumbSpan
    draggingRef.current = true
    setIsDragging(true)
    dragThumbFractionRef.current = insideViewport
      ? clamp((position - viewportRange.top) / thumbSpan)
      : 0.5
    event.currentTarget.setPointerCapture(event.pointerId)
    if (!insideViewport) {
      navigateToViewportTarget(position, 0.5, event.currentTarget)
    }
  }, [navigateToViewportTarget, viewportRange])

  const handlePointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current) {
      const rect = event.currentTarget.getBoundingClientRect()
      navigateToViewportTarget((event.clientY - rect.top) / Math.max(1, rect.height), dragThumbFractionRef.current, event.currentTarget)
    }
  }, [navigateToViewportTarget])

  const stopDragging = useCallback(() => {
    draggingRef.current = false
    setIsDragging(false)
    dragThumbFractionRef.current = 0.5
  }, [])

  const usedFraction = contextUsage ? clamp(contextUsage.usedTokens / contextUsage.capacityTokens) : null
  const tooltipLegendStats = useMemo(() => {
    if (!contextUsage) return legendStats
    const rawTotal = legendStats.reduce((total, stat) => total + stat.estimatedTokens, 0)
    return legendStats.map(stat => {
      const tokens = rawTotal > 0 ? contextUsage.usedTokens * stat.estimatedTokens / rawTotal : 0
      return { ...stat, estimatedTokens: tokens, percentage: tokens / contextUsage.capacityTokens * 100 }
    })
  }, [contextUsage, legendStats])
  // Turn ticks share the Conversation turn scrollbar's notion of a turn.
  const turnMarks = useMemo(() => {
    if (totalEstimatedTokens <= 0) return []
    const starts = new Map<string, number>()
    for (const segment of segments) if (segment.anchorKey && !starts.has(segment.anchorKey)) starts.set(segment.anchorKey, segment.startTokens)
    return messages.flatMap(message => {
      const turn = getConversationTurn(message)
      const key = turn && getContextScrollbarAnchorKey(message)
      const start = key ? starts.get(key) : undefined
      return turn && start !== undefined ? [{ key: key!, kind: turn.kind, top: start / totalEstimatedTokens }] : []
    })
  }, [messages, segments, totalEstimatedTokens])
  const compactionEnd = useMemo(() => {
    const block = segments.filter(segment => segment.tone === 'context-block').at(-1)
    return block && totalEstimatedTokens > 0 ? block.endTokens / totalEstimatedTokens : null
  }, [segments, totalEstimatedTokens])
  const usagePercent = usedFraction === null ? null : Math.round(usedFraction * 100)
  const formatTokens = (tokens: number) => `${formatCount(tokens / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}K`
  const viewportTop = viewportRange?.top ?? 0
  const viewportBottom = viewportRange?.bottom ?? viewportTop

  if (!historyComplete) return null

  return (
    <div className="foxwarm-context-scrollbar-shell" data-context-scrollbar-dragging={isDragging || undefined} aria-label={t('contextScrollbar.label')} onContextMenu={(event) => { event.preventDefault(); setScaleMenu({ x: event.clientX, y: event.clientY }) }}>
      <div
        className="foxwarm-context-scrollbar"
        draggable={false}
        role="scrollbar"
        tabIndex={0}
        aria-label={t('contextScrollbar.scrollbar')}
        aria-controls={containerId}
        aria-valuemin={0}
        aria-valuemax={totalEstimatedTokens}
        aria-valuenow={Math.round(viewportTop * totalEstimatedTokens)}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.preventDefault()
          handlePointerDown(event)
        }}
        onPointerMove={handlePointerMove}
        onPointerUp={stopDragging}
        onPointerCancel={stopDragging}
        onDragStart={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key === 'Home') navigateAtClientY(event.currentTarget.getBoundingClientRect().top, event.currentTarget)
          if (event.key === 'End') navigateAtClientY(event.currentTarget.getBoundingClientRect().bottom, event.currentTarget)
        }}
      >
        <div className="foxwarm-context-scrollbar-used" aria-hidden="true">
          {segments.map(segment => {
            if (segment.estimatedTokens <= 0) return null
            const height = totalEstimatedTokens > 0 ? (segment.estimatedTokens / totalEstimatedTokens) * 100 : 0
            return <div key={segment.key} data-context-category={segment.category} className={`foxwarm-context-scrollbar-segment foxwarm-context-scrollbar-tone-${segment.tone}${segment.category === 'model' ? ' foxwarm-context-scrollbar-segment-model-content' : ''}`} style={{ height: `${height}%` }} />
          })}
        </div>
        {turnMarks.map(mark => <div key={mark.key} aria-hidden="true" className="foxwarm-context-scrollbar-turn" data-turn-kind={mark.kind} style={{ top: `${mark.top * 100}%` }} />)}
        {compactionEnd !== null && <div aria-hidden="true" className="foxwarm-context-scrollbar-compaction" style={{ top: `${compactionEnd * 100}%` }} />}
        {viewportRange && (
          <div className="foxwarm-context-scrollbar-viewport" style={{ top: `${viewportTop * 100}%`, height: `${(viewportBottom - viewportTop) * 100}%`, minHeight: MIN_THUMB_HEIGHT_PX }} />
        )}
      </div>
      <ContextMenu open={scaleMenu !== null} point={scaleMenu} entries={scaleMenuEntries} onClose={() => setScaleMenu(null)} />
      <div className="foxwarm-context-scrollbar-info">
        <button
          type="button"
          draggable={false}
          className="foxwarm-context-scrollbar-info-button"
          data-memory-warning={memorySize?.overThreshold || undefined}
          data-context-usage={usagePercent === null ? 'unknown' : 'measured'}
          style={usedFraction === null ? undefined : { ['--foxwarm-context-usage' as string]: `${usedFraction * 100}%` }}
          aria-label={usagePercent === null ? t('contextScrollbar.usageButtonUnknown') : t('contextScrollbar.usageButton', { percent: formatCount(usagePercent) })}
          onPointerDown={(event) => { event.preventDefault(); event.stopPropagation() }}
          onClick={(event) => event.stopPropagation()}
          onDragStart={(event) => event.preventDefault()}
        >
          {usagePercent === null ? '–' : formatCount(usedFraction!, { style: 'percent', maximumFractionDigits: 0 })}
        </button>
        <div className="foxwarm-context-scrollbar-tooltip" role="tooltip">
          {memorySize && <div className={`foxwarm-memory-size mb-2 text-xs leading-5 border-b border-fw-border pb-2 ${memorySize.overThreshold ? "text-fw-warning" : ""}`} data-memory-warning={memorySize.overThreshold}>
            <div>{t('contextScrollbar.memory', { size: formatCount(memorySize.bytes / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 }), tokens: formatCount(memorySize.estimatedTokens) })}</div>
            {memorySize.overThreshold && <div>{t('contextScrollbar.memoryOver', { percent: formatCount(memorySize.thresholdFraction * 100) })}</div>}
          </div>}
          {contextUsage?.estimated && <div className="mb-1 text-xs">{t('contextScrollbar.estimated')}</div>}
          {contextUsage && <>
            <div className="foxwarm-context-scrollbar-usage-summary">{t('contextScrollbar.usedOfCapacity', { used: formatTokens(contextUsage.usedTokens), capacity: formatTokens(contextUsage.capacityTokens) })}</div>
            <div className="foxwarm-context-scrollbar-usage-bar" aria-hidden="true">
              {tooltipLegendStats.map(stat => stat.percentage > 0 && <span key={stat.category} className={`foxwarm-context-scrollbar-category-${stat.category}`} style={{ width: `${stat.percentage}%` }} />)}
            </div>
          </>}
          {tooltipLegendStats.map(stat => (
            <div key={stat.category} className="foxwarm-context-scrollbar-legend-row">
              <span className={`foxwarm-context-scrollbar-legend-swatch foxwarm-context-scrollbar-category-${stat.category}`} />
              <span className="foxwarm-context-scrollbar-legend-label">{t(legendLabels[stat.category])}</span>
              <span className="foxwarm-context-scrollbar-legend-value">{formatTooltipValue(stat.estimatedTokens, stat.percentage)}</span>
            </div>
          ))}
          <div className="foxwarm-context-scrollbar-legend-row">
            <span className="foxwarm-context-scrollbar-legend-swatch foxwarm-context-scrollbar-category-free" />
            <span className="foxwarm-context-scrollbar-legend-label">{t(legendLabels.free)}</span>
            <span className="foxwarm-context-scrollbar-legend-value">{contextUsage ? formatTooltipValue(contextUsage.freeTokens, (1 - usedFraction!) * 100) : t('contextScrollbar.unknown')}</span>
          </div>
        </div>
      </div>
    </div>
  )
})

export default ContextScrollbar
