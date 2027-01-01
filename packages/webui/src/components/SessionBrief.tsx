import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronUp, Copy, GitCommit, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { formatAge } from '../i18n/format'
import { formatReference, parseSearchReference } from '../globalSearch'
import { useMasterNodeOffered } from '../masterNode'
import { usePreviewNode } from '../useNodeDirectory'
import { useSessionPanelPreference } from '../sessionPanel'
import { hasBrief, useBriefBaseline, useBriefDocument, type BriefDocument, type BriefStamp } from '../sessionBrief'
import type { CodeCommitTarget } from '../commitMarker'
import type { OpenCodeCommitHandler } from './CommitMarkerCard'
import { copyTextToClipboard } from '../clipboard'
import ContextMenu from './ContextMenu'
import BottomSheet from './BottomSheet'
import { MarkdownContent } from './AssistantMarkdown'
import { pageLinkRenderer } from './pageLinks'
import { codeFileLinkRenderer, type OpenCodeFileHandler } from './CodeFileLink'
import { useAgentFrozen } from '../agentTransfers'
import { useCodeLinkMenu } from './CodeLinkMenu'
import { formatFileSize } from './FileViewerDialog'
import { renderBrief } from './briefMarkdown'
import { REFERENCE_ATTRIBUTE } from './referenceLinks'
import { NoteButton, NotedText, NoteEditor, NotePickHint, NotesBar, revealNote, useDocNotes } from './DocNotes'
import './SessionBrief.css'

export interface BriefActions {
  currentNode?: string | null
  cwd?: string | null
  onOpenTask?: (id: string) => void
  /** `seq` is null for a `B#N` reference, whose first message the opener looks up. */
  onOpenMessage?: (id: string, seq: number | null, reference: string) => void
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
  return time ? <span className="shrink-0 text-fw-small text-fw-text-subtle">{now - time < 60_000 ? t('sessionPanel.brief.updatedNow') : t('sessionPanel.brief.updated', { age: formatAge(time, now) })}</span> : null
}

export function BriefCodeButton({ brief, onOpen }: { brief: BriefDocument; onOpen?: OpenCodeFileHandler }) {
  const { t } = useI18n()
  return brief.path && brief.codeTarget && onOpen ? <button type="button" className="fw-button fw-button-secondary fw-button-compact shrink-0" onClick={() => onOpen(brief.path!, undefined, brief.codeTarget)}>{t('sessionPanel.brief.openInCode')}</button> : null
}

export function BriefCommit({ target, onOpen }: { target: CodeCommitTarget; onOpen?: OpenCodeCommitHandler }) {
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
      { key: 'open', label: t('sessionPanel.brief.viewCommit'), icon: <GitCommit size={15} />, onSelect: () => void act(() => onOpen(target)) },
      { key: 'copy', label: t('sessionPanel.brief.copyCommit'), icon: <Copy size={15} />, onSelect: () => void act(() => copyTextToClipboard(target.commitId)) },
    ]} />}
  </>
}

export function BriefBody({ id, brief, compact, title, agent, onSent, actionsSlot, currentNode, cwd, onOpenTask, onOpenMessage, onOpenCodeFile, onOpenCodeCommit }: BriefActions & { id: string; brief: BriefDocument; compact?: boolean; title?: string; /** Of a brief shown outside its Chat, whose own readers already know whether it can be written to. */ agent?: string | null; onSent?: () => void; /** Where the reader's header takes the Comment button. */ actionsSlot?: HTMLElement | null }) {
  const { t } = useI18n()
  const [{ briefExpanded }, update] = useSessionPanelPreference()
  const box = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const { activate, element } = useCodeLinkMenu(onOpenCodeFile)
  const master = useMasterNodeOffered()
  const previewNode = usePreviewNode(currentNode || 'master')
  const [below, setBelow] = useState(0)
  const { baseline, clear } = useBriefBaseline(id, brief)
  const text = brief.text ?? ''
  const references = !!onOpenTask || !!onOpenMessage
  const { parts, changes } = useMemo(() => {
    const nodeId = currentNode || 'master'
    const base = { nodeId, cwd: cwd || (nodeId === 'master' ? brief.masterCwd : undefined) }
    const files = activate ? codeFileLinkRenderer(base, master) : undefined
    const links = files || previewNode ? pageLinkRenderer(previewNode, files) : undefined
    return renderBrief(text, baseline, references, links)
  }, [text, baseline, master, currentNode, cwd, brief.masterCwd, previewNode, !!activate, references])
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
  const source = useMemo(() => ({ brief: id }), [id])
  const frozen = useAgentFrozen(agent)
  const notes = useDocNotes(brief.state === 'ok' && !frozen ? source : null, { text, fixed: id, title, aside: compact })
  const jump = (event: MouseEvent) => {
    const raw = (event.target as Element).closest(`a[${REFERENCE_ATTRIBUTE}]`)?.getAttribute(REFERENCE_ATTRIBUTE)
    if (!raw) return
    event.preventDefault()
    event.stopPropagation()
    const ref = parseSearchReference(raw)
    if (ref?.kind === 'task') onOpenTask?.(ref.taskId)
    else if (ref) onOpenMessage?.(ref.sessionId ?? id, ref.kind === 'message' ? ref.start : null, formatReference(ref))
  }
  if (brief.state !== 'ok') return <div className={`space-y-2 text-fw-control text-fw-text-muted ${compact ? 'px-4 pb-2' : ''}`}>
    <p>{brief.state === 'not-text' ? t('sessionPanel.brief.notText') : brief.state === 'too-large' ? t('sessionPanel.brief.tooLarge', { size: formatFileSize(brief.bytes) }) : t('sessionPanel.brief.unavailable')}</p>
    {compact && <BriefCodeButton brief={brief} onOpen={onOpenCodeFile} />}
  </div>
  const clipped = compact && overflow && !briefExpanded
  return <div className={compact ? 'px-3.5 pb-1.5' : ''} onKeyDown={event => { if (event.key === 'Escape' && notes.escape()) { event.preventDefault(); event.stopPropagation() } }}>
    {actionsSlot && notes.enabled && createPortal(<NoteButton compact active={notes.picking} onClick={() => notes.setPicking(!notes.picking)} />, actionsSlot)}
    {notes.picking && <div className="mb-2 overflow-hidden rounded-fw-md"><NotePickHint /></div>}
    {changes > 0 && <div data-brief-changes className="mb-2 flex min-w-0 items-center gap-2 rounded-fw-md bg-fw-accent-surface/60 px-2.5 py-1 text-fw-small text-fw-text">
      <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-fw-accent" />
      <span className="min-w-0 flex-1">{t('sessionPanel.brief.changes', { count: changes })}</span>
      <button type="button" onClick={clear} className="shrink-0 rounded-fw-sm px-1 font-medium text-fw-accent hover:underline">{t('sessionPanel.brief.clearMarks')}</button>
    </div>}
    <div className="foxwarm-brief-clip relative overflow-hidden" style={clipped ? { maxHeight: 'min(360px, 45vh)' } : undefined}>
      <div ref={box} data-brief-body className={`foxwarm-brief flow-root${compact ? ' foxwarm-brief-compact' : ''}`} onClickCapture={jump}>
        <NotedText notes={notes} revision={parts}>{parts.map((part, index) => part.kind === 'markdown'
          ? <MarkdownContent key={index} text={part.text} rendered={part.rendered} onCodeLink={activate} />
          : <div key={index} data-brief-changed={part.changed ? '' : undefined}><BriefCommit target={part.target} onOpen={onOpenCodeCommit} /></div>)}</NotedText>
      </div>
      {clipped && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-fw-surface" />}
    </div>
    {compact && overflow && <div className="mt-1 flex items-center gap-2 text-fw-small">
      <button type="button" data-brief-expand aria-expanded={briefExpanded} onClick={() => update({ briefExpanded: !briefExpanded })} className="inline-flex shrink-0 items-center gap-1 rounded-fw-sm py-1 font-medium text-fw-text-muted hover:text-fw-text-strong">
        {briefExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        {briefExpanded ? t('sessionPanel.brief.showLess') : t('sessionPanel.brief.showFull')}
      </button>
      {clipped && below > 0 && <span data-brief-below className="truncate text-fw-accent">{t('sessionPanel.brief.moreChangesBelow', { count: below })}</span>}
    </div>}
    <div className={compact ? '' : 'sticky bottom-0 z-[2] mt-4'}><NotesBar notes={notes} narrow={compact} onReveal={note => revealNote(box.current, note)} onSent={onSent} /></div>
    <NoteEditor notes={notes} />
    {element}
  </div>
}

type ReaderProps = BriefActions & { id: string; title: string; stamp?: BriefStamp }

/** A reader always follows its own Session, including when its Chat tab has closed. */
export function BriefReader({ id, title, agent, stamp, onClose, onSent, side, ...actions }: ReaderProps & { agent?: string | null; onClose?: () => void; /** After notes were queued for its Session; closes the reader by default. */ onSent?: () => void; side?: boolean }) {
  const { t } = useI18n()
  useEffect(() => {
    if (!side || !onClose) return
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) onClose() }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [side, onClose])
  const brief = useBriefDocument(id, stamp)
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const body = brief && hasBrief(brief) ? <BriefBody id={id} brief={brief} title={title} agent={agent} onSent={onSent ?? onClose} actionsSlot={slot} {...actions} />
    : <p className="text-fw-control text-fw-text-muted">{t(brief ? 'sessionPanel.brief.none' : 'common.loading')}</p>
  if (onClose) {
    const heading = <div className="flex shrink-0 items-center gap-3 border-b border-fw-border px-4 pb-3">
      <div className="min-w-0 flex-1">
        <div className="text-fw-ui font-semibold text-fw-text-strong">{t('sessionPanel.brief')}</div>
        <div className="flex items-center gap-1.5 text-fw-small text-fw-text-muted"><span className="truncate">{title}</span>{brief?.updatedAt && <>· <BriefAge time={brief.updatedAt} /></>}</div>
      </div>
      <span ref={setSlot} className="contents" />
      <button type="button" autoFocus={side} aria-label={t('common.close')} data-tooltip className="fw-button fw-button-ghost" onClick={onClose}><X size={18} /></button>
    </div>
    const content = <div className="min-h-0 overflow-y-auto px-4 pb-6 pt-3">
      {body}
      {brief && hasBrief(brief) && brief.state !== 'ok' && <BriefCodeButton brief={brief} onOpen={actions.onOpenCodeFile} />}
    </div>
    if (side) return createPortal(<aside data-brief-side={id} role="dialog" aria-label={t('sessionPanel.brief')}
      className="fixed inset-y-0 right-0 z-40 flex w-[min(40rem,48vw)] flex-col border-l border-fw-border bg-fw-surface pt-3 shadow-2xl">
      {heading}{content}
    </aside>, document.body)
    return <BottomSheet data-brief-sheet="" onClose={onClose} aria-label={t('sessionPanel.brief')} className="h-[88dvh] !max-h-[88dvh]"
      onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } }} heading={heading}>
      {content}
    </BottomSheet>
  }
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
        <div className="flex items-center gap-2"><span ref={setSlot} className="contents" />{brief && hasBrief(brief) && <BriefCodeButton brief={brief} onOpen={actions.onOpenCodeFile} />}</div>
      </div>
      {body}
    </div>
  </div>
}
