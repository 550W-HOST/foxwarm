import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { ChevronDown, ChevronUp, Copy, GitCommit, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { formatAge } from '../i18n/format'
import { formatReference, parseSearchReference } from '../globalSearch'
import { useMasterNodeOffered } from '../masterNode'
import { useSessionPanelPreference } from '../sessionPanel'
import { hasBrief, useBriefBaseline, useBriefDocument, type BriefDocument, type BriefStamp } from '../sessionBrief'
import type { CodeCommitTarget } from '../commitMarker'
import type { OpenCodeCommitHandler } from './CommitMarkerCard'
import { copyTextToClipboard } from './chatShared'
import ContextMenu from './ContextMenu'
import BottomSheet from './BottomSheet'
import { MarkdownContent } from './AssistantMarkdown'
import { codeFileLinkRenderer, type OpenCodeFileHandler } from './CodeFileLink'
import { useCodeLinkMenu } from './CodeLinkMenu'
import { formatFileSize } from './FileViewerDialog'
import { renderBrief } from './briefMarkdown'
import './SessionBrief.css'

export interface BriefActions {
  currentNode?: string | null
  cwd?: string | null
  onOpenTask?: (id: string) => void
  onOpenMessage?: (id: string, seq: number, reference: string) => void
  onOpenCodeFile?: OpenCodeFileHandler
  onOpenCodeCommit?: OpenCodeCommitHandler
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

function BriefCommit({ target, onOpen }: { target: CodeCommitTarget; onOpen?: OpenCodeCommitHandler }) {
  const { t } = useI18n()
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [error, setError] = useState('')
  const act = async (action: () => void | Promise<void>) => {
    setError('')
    try { await action() } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
  }
  if (!onOpen) return <code>{target.commitId.slice(0, 12)}</code>
  return <>
    <button type="button" data-brief-commit aria-haspopup="menu" aria-expanded={!!anchor} onClick={event => setAnchor(anchor ? null : event.currentTarget)} title={`${target.nodeId}:${target.path}`}
      className="inline-flex items-center gap-1 rounded-fw-sm font-mono text-fw-small text-fw-accent hover:underline"><GitCommit size={15} />{target.commitId.slice(0, 12)}</button>
    {error && <span role="alert" className="ml-2 text-fw-small text-fw-danger">{error}</span>}
    {anchor && <ContextMenu open anchor={anchor} trigger={anchor} preferredPlacement="bottom-start" title={target.commitId.slice(0, 12)} onClose={() => setAnchor(null)} entries={[
      { key: 'open', label: t('brief.viewCommit'), icon: <GitCommit size={15} />, onSelect: () => void act(() => onOpen(target)) },
      { key: 'copy', label: t('brief.copyCommit'), icon: <Copy size={15} />, onSelect: () => void act(() => copyTextToClipboard(target.commitId)) },
    ]} />}
  </>
}

export function BriefBody({ id, brief, compact, currentNode, cwd, onOpenTask, onOpenMessage, onOpenCodeFile, onOpenCodeCommit }: BriefActions & { id: string; brief: BriefDocument; compact?: boolean }) {
  const { t } = useI18n()
  const [{ briefExpanded }, update] = useSessionPanelPreference()
  const box = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const { activate, element } = useCodeLinkMenu(onOpenCodeFile)
  const master = useMasterNodeOffered()
  const [below, setBelow] = useState(0)
  const { baseline, clear } = useBriefBaseline(id, brief)
  const text = brief.text ?? ''
  const references = !!onOpenTask || !!onOpenMessage
  const { parts, changes } = useMemo(() => {
    const nodeId = currentNode || 'master'
    const base = { nodeId, cwd: cwd || (nodeId === 'master' ? brief.masterCwd : undefined) }
    const links = activate ? codeFileLinkRenderer(base, master) : undefined
    return renderBrief(text, baseline, references, links)
  }, [text, baseline, master, currentNode, cwd, brief.masterCwd, !!activate, references])
  useLayoutEffect(() => {
    const body = box.current
    if (!compact || !body) return
    const measure = () => {
      const limit = Math.min(360, window.innerHeight * .45)
      setOverflow(body.scrollHeight > limit)
      const cutoff = body.getBoundingClientRect().top + limit
      setBelow([...body.querySelectorAll('[data-brief-changed]')].filter(block => block.getBoundingClientRect().bottom > cutoff).length)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    window.addEventListener('resize', measure)
    measure()
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [compact, parts])
  const jump = (event: MouseEvent) => {
    const raw = (event.target as Element).closest<HTMLElement>('a[data-brief-ref]')?.dataset.briefRef
    if (!raw) return
    event.preventDefault()
    event.stopPropagation()
    const ref = parseSearchReference(raw)
    if (ref?.kind === 'task') onOpenTask?.(ref.taskId)
    if (ref?.kind === 'message') onOpenMessage?.(ref.sessionId ?? id, ref.start, formatReference(ref))
  }
  if (brief.state !== 'ok') return <div className={`space-y-2 text-fw-control text-fw-text-muted ${compact ? 'px-4 pb-2' : ''}`}>
    <p>{brief.state === 'not-text' ? t('brief.notText') : brief.state === 'too-large' ? t('brief.tooLarge', { size: formatFileSize(brief.bytes) }) : t('brief.unavailable')}</p>
    {compact && <BriefCodeButton brief={brief} onOpen={onOpenCodeFile} />}
  </div>
  const clipped = compact && overflow && !briefExpanded
  return <div className={compact ? 'px-3.5 pb-1.5' : ''}>
    {changes > 0 && <div data-brief-changes className="mb-2 flex min-w-0 items-center gap-2 rounded-fw-md bg-fw-accent-surface/60 px-2.5 py-1 text-fw-small text-fw-text">
      <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-fw-accent" />
      <span className="min-w-0 flex-1">{t('brief.changes', { count: changes })}</span>
      <button type="button" onClick={clear} className="shrink-0 rounded-fw-sm px-1 font-medium text-fw-accent hover:underline">{t('brief.clearMarks')}</button>
    </div>}
    <div className="relative overflow-hidden" style={clipped ? { maxHeight: 'min(360px, 45vh)' } : undefined}>
      <div ref={box} data-brief-body className={`foxwarm-brief flow-root${compact ? ' foxwarm-brief-compact' : ''}`} onClickCapture={jump}>
        {parts.map((part, index) => part.kind === 'markdown'
          ? <MarkdownContent key={index} text={part.text} rendered={part.rendered} onCodeLink={activate} />
          : <div key={index} data-brief-changed={part.changed ? '' : undefined}><BriefCommit target={part.target} onOpen={onOpenCodeCommit} /></div>)}
      </div>
      {clipped && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-fw-surface" />}
    </div>
    {compact && overflow && <div className="mt-1 flex items-center gap-2 text-fw-small">
      <button type="button" data-brief-expand aria-expanded={briefExpanded} onClick={() => update({ briefExpanded: !briefExpanded })} className="inline-flex shrink-0 items-center gap-1 rounded-fw-sm py-1 font-medium text-fw-text-muted hover:text-fw-text-strong">
        {briefExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        {briefExpanded ? t('brief.showLess') : t('brief.showFull')}
      </button>
      {clipped && below > 0 && <span data-brief-below className="truncate text-fw-accent">{t('brief.moreChangesBelow', { count: below })}</span>}
    </div>}
    {element}
  </div>
}

type ReaderProps = BriefActions & { id: string; title: string; stamp?: BriefStamp }

/** A reader always follows its own Session, including when its Chat tab has closed. */
export function BriefReader({ id, title, stamp, onClose, ...actions }: ReaderProps & { onClose?: () => void }) {
  const { t } = useI18n()
  const brief = useBriefDocument(id, stamp)
  const body = brief && hasBrief(brief) ? <BriefBody id={id} brief={brief} {...actions} />
    : <p className="text-fw-control text-fw-text-muted">{t(brief ? 'brief.none' : 'common.loading')}</p>
  if (onClose) return <BottomSheet data-brief-sheet="" onClose={onClose} aria-label={t('sessionPanel.brief')} className="h-[88dvh] !max-h-[88dvh]"
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } }}
    heading={<div className="flex shrink-0 items-center gap-3 border-b border-fw-border px-4 pb-3">
      <div className="min-w-0 flex-1">
        <div className="text-fw-ui font-semibold text-fw-text-strong">{t('sessionPanel.brief')}</div>
        <div className="flex items-center gap-1.5 text-fw-small text-fw-text-subtle"><span className="truncate">{title}</span>{brief?.updatedAt && <>· <BriefAge time={brief.updatedAt} /></>}</div>
      </div>
      <button type="button" aria-label={t('common.close')} className="fw-button fw-button-ghost" onClick={onClose}><X size={18} /></button>
    </div>}>
    <div className="px-4 pb-6 pt-3">{body}</div>
  </BottomSheet>
  return <div data-brief-pane={id} className="h-full min-h-0 overflow-y-auto bg-fw-surface">
    <div className="mx-auto max-w-[760px] px-6 py-7">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-fw-border pb-4">
        <div className="min-w-0">
          <div className="text-fw-small font-medium text-fw-text-muted">{t('sessionPanel.brief')}</div>
          <h1 className="my-1 break-words text-fw-title font-semibold text-fw-text-strong">{title}</h1>
          <div className="flex items-center gap-2 text-fw-small text-fw-text-subtle"><BriefAge time={brief?.updatedAt} />
            {brief?.path && <><span aria-hidden="true">·</span><span className="truncate font-mono">{brief.path}</span></>}
          </div>
        </div>
        {brief && hasBrief(brief) && <BriefCodeButton brief={brief} onOpen={actions.onOpenCodeFile} />}
      </div>
      {body}
    </div>
  </div>
}
