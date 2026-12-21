import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { formatAge } from '../i18n/format'
import { formatReference, parseSearchReference } from '../globalSearch'
import { useMasterNodeOffered } from '../masterNode'
import { useSessionPanelPreference } from '../sessionPanel'
import { useMarkBriefSeen, type BriefDocument } from '../sessionBrief'
import { MarkdownContent } from './AssistantMarkdown'
import { codeFileLinkRenderer, type OpenCodeFileHandler } from './CodeFileLink'
import { useCodeLinkMenu } from './CodeLinkMenu'
import { formatFileSize } from './FileViewerDialog'
import { renderAssistantMarkdownSegmentsWithSanitizer } from './markdownRenderer'
import { briefReferences } from './briefMarkdown'
import './SessionBrief.css'

export interface BriefActions {
  currentNode?: string | null
  cwd?: string | null
  onOpenTask?: (id: string) => void
  onOpenMessage?: (id: string, seq: number, reference: string) => void
  onOpenCodeFile?: OpenCodeFileHandler
}

export function BriefAge({ time }: { time?: number }) {
  const { t } = useI18n()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  return time ? <span className="shrink-0 text-fw-small text-fw-text-subtle">{now - time < 60_000 ? t('brief.updatedNow') : t('brief.updated', { age: formatAge(time, now) })}</span> : null
}

export function BriefCodeButton({ brief, onOpen }: { brief: BriefDocument; onOpen?: OpenCodeFileHandler }) {
  const { t } = useI18n()
  return brief.path && brief.codeTarget && onOpen ? <button type="button" className="fw-button fw-button-secondary fw-button-compact shrink-0" onClick={() => onOpen(brief.path!, undefined, brief.codeTarget)}>{t('brief.openInCode')}</button> : null
}

export function BriefBody({ id, brief, compact, currentNode, cwd, onOpenTask, onOpenMessage, onOpenCodeFile }: BriefActions & { id: string; brief: BriefDocument; compact?: boolean }) {
  const { t } = useI18n()
  const [{ briefExpanded }, update] = useSessionPanelPreference()
  const box = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const { activate, element } = useCodeLinkMenu(onOpenCodeFile)
  const master = useMasterNodeOffered()
  useMarkBriefSeen(id, brief)
  const text = brief.text ?? ''
  const references = !!onOpenTask || !!onOpenMessage
  const rendered = useMemo(() => {
    const base = { nodeId: currentNode || 'master', cwd: cwd ?? undefined }
    const links = activate ? codeFileLinkRenderer(base, master) : undefined
    return renderAssistantMarkdownSegmentsWithSanitizer(text, undefined, undefined, false, links, references ? briefReferences : undefined)
  }, [text, master, currentNode, cwd, !!activate, references])
  useLayoutEffect(() => {
    const body = box.current
    if (!compact || !body) return
    const measure = () => setOverflow(body.scrollHeight > Math.min(360, window.innerHeight * .45))
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    window.addEventListener('resize', measure)
    measure()
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [compact, rendered])
  const jump = (event: MouseEvent) => {
    const raw = (event.target as Element).closest<HTMLElement>('a[data-brief-ref]')?.dataset.briefRef
    if (!raw) return
    event.preventDefault()
    event.stopPropagation()
    const ref = parseSearchReference(raw)
    if (ref?.kind === 'task') onOpenTask?.(ref.taskId)
    if (ref?.kind === 'message') onOpenMessage?.(ref.sessionId ?? id, ref.start, formatReference(ref))
  }
  if (brief.state !== 'ok') return <div className="space-y-2 text-fw-control text-fw-text-muted">
    <p>{brief.state === 'not-text' ? t('brief.notText') : brief.state === 'too-large' ? t('brief.tooLarge', { size: formatFileSize(brief.bytes) }) : t('brief.unavailable')}</p>
    {compact && <BriefCodeButton brief={brief} onOpen={onOpenCodeFile} />}
  </div>
  const clipped = compact && overflow && !briefExpanded
  return <div className={compact ? 'px-3.5 pb-1.5' : ''}>
    <div className="relative overflow-hidden" style={clipped ? { maxHeight: 'min(360px, 45vh)' } : undefined}>
      <div ref={box} data-brief-body className={`foxwarm-brief flow-root${compact ? ' foxwarm-brief-compact' : ''}`} onClickCapture={jump}>
        <MarkdownContent text={text} rendered={rendered} onCodeLink={activate} />
      </div>
      {clipped && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-fw-surface" />}
    </div>
    {compact && overflow && <div className="mt-1 flex items-center gap-2 text-fw-small">
      <button type="button" data-brief-expand aria-expanded={briefExpanded} onClick={() => update({ briefExpanded: !briefExpanded })} className="inline-flex shrink-0 items-center gap-1 rounded-fw-sm py-1 font-medium text-fw-text-muted hover:text-fw-text-strong">
        {briefExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        {briefExpanded ? t('brief.showLess') : t('brief.showFull')}
      </button>
    </div>}
    {element}
  </div>
}
