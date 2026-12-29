// The files a turn changed: one line under its last Activity, listed in place when opened.
import { useId, useState } from 'react'
import { BookText, ChevronRight, File, FileText, Globe, Image, Music, Video } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { fileBaseName, type NodeFileRef } from '../nodeFiles'
import { nodeTargetAllowed, useMasterNodeOffered } from '../masterNode'
import { groupTurnFiles, shortFolder, turnFileKind, turnFileNames, type TurnFile, type TurnFiles } from '../turnFiles'
import { normalizeCodePath } from '../vscodeWeb'
import { CodeFileLink, type OpenCodeFileHandler } from './CodeFileLink'
import { NodeFileViewer, useCodeLinkMenu } from './CodeLinkMenu'
import { fileImageMime, fileMediaKind } from './FileViewerDialog'

const SHOWN = 5
const TOGGLE = 'flex min-w-0 items-center gap-2 rounded px-2 text-left text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus-visible:outline focus-visible:outline-fw-focus-ring'

const TAG = 'shrink-0 rounded border border-fw-border px-1 text-[10.5px] leading-[15px] text-fw-text-muted'

function Icon({ file }: { file: TurnFile }) {
  const media = fileMediaKind(file.path)
  const Shape = file.memory ? BookText : fileImageMime(file.path) ? Image : media === 'video' ? Video : media === 'audio' ? Music
    : /\.html?$/i.test(file.path) ? Globe : turnFileKind(file.path) === 'code' ? File : FileText
  return <Shape size={14} aria-hidden="true" className="shrink-0 text-fw-text-muted" />
}

/** Files that open on a click: those people read first, then code in one row. `plain` lists them all alike. */
export function TurnFileList({ files, plain, note, isMobile, onOpenCodeFile, onResize }: {
  files: readonly TurnFile[]
  plain?: boolean
  note?: string
  isMobile: boolean
  onOpenCodeFile?: OpenCodeFileHandler
  /** Runs before the list changes height. */
  onResize?: () => void
}) {
  const { t } = useI18n()
  const [all, setAll] = useState(false)
  const [codeOpen, setCodeOpen] = useState(false)
  const [viewing, setViewing] = useState<{ file: NodeFileRef; anchor: HTMLElement } | null>(null)
  const menu = useCodeLinkMenu(onOpenCodeFile)
  const masterOffered = useMasterNodeOffered()
  const { readable, code } = plain ? { readable: files, code: [] } : groupTurnFiles(files)
  // Code alone needs no line of its own.
  const main = readable.length ? readable : code
  const shown = all ? main : main.slice(0, SHOWN)
  const change = (update: () => void) => { onResize?.(); update() }

  const row = (file: TurnFile) => {
    const name = file.memory ? file.path : fileBaseName(file.path)
    const full = file.memory ? file.fullPath : file.located === false ? undefined : file.path
    const folder = file.memory ? '' : shortFolder(file.path)
    const content = <>
      <Icon file={file} />
      <span className={`min-w-0 truncate text-fw-text ${file.deleted ? 'line-through' : ''}`}>{name}</span>
      {file.memory && <span className={TAG}>{t('timeline.changed.memory')}</span>}
      {file.created && !file.deleted && <span className={TAG}>{t('timeline.changed.created')}</span>}
      <span className="min-w-0 flex-1 truncate text-fw-text-subtle">{folder}</span>
    </>
    const className = `flex w-full min-w-0 items-center gap-2 rounded px-2 text-left text-xs !no-underline ${isMobile ? 'min-h-11' : 'min-h-7'}`
    const active = `${className} hover:bg-fw-hover focus-visible:outline focus-visible:outline-fw-focus-ring`
    const path = full && !file.deleted ? normalizeCodePath(full) : null
    return <li key={`${file.nodeId}\n${full ?? file.path}`} data-turn-file={file.path} title={full ?? file.path}>
      {path && turnFileKind(file.path) === 'viewer' && nodeTargetAllowed(file.nodeId, masterOffered)
        ? <button type="button" className={active} onClick={event => setViewing({ file: { nodeId: file.nodeId, path }, anchor: event.currentTarget })}>{content}</button>
        : path && menu.activate
          ? <CodeFileLink label={full!} target={{ nodeId: file.nodeId, resolvedPath: full! }} onActivate={menu.activate} className={active}>{content}</CodeFileLink>
          : <div className={className}>{content}</div>}
    </li>
  }

  return <>
    <ul className="m-0 list-none p-0">{shown.map(row)}</ul>
    {main.length > shown.length && <button type="button" onClick={() => change(() => setAll(true))} className={`${TOGGLE} ${isMobile ? 'min-h-11' : 'min-h-7'}`}>{t('timeline.changed.rest', { count: main.length - shown.length })}</button>}
    {main !== code && code.length > 0 && <>
      <button type="button" data-turn-files-code aria-expanded={codeOpen} onClick={() => change(() => setCodeOpen(!codeOpen))} className={`${TOGGLE} ${isMobile ? 'min-h-11' : 'min-h-7'}`}>
        <ChevronRight size={13} aria-hidden="true" className={`shrink-0 transition-transform ${codeOpen ? 'rotate-90' : ''}`} />
        {t('timeline.changed.code', { count: code.length })}
      </button>
      {codeOpen && <ul className="m-0 list-none p-0 pl-4">{code.map(row)}</ul>}
    </>}
    {note && <p className="m-0 px-2 py-1 text-xs text-fw-text-subtle">{note}</p>}
    {menu.element}
    {viewing && <span className="contents" onClick={event => event.stopPropagation()}>
      <NodeFileViewer file={viewing.file} returnFocus={viewing.anchor} onOpenCodeFile={onOpenCodeFile}
        onOpenInCode={onOpenCodeFile && (() => { setViewing(null); onOpenCodeFile(viewing.file.path, undefined, { nodeId: viewing.file.nodeId, resolvedPath: viewing.file.path }) })}
        onClose={() => setViewing(null)} />
    </span>}
  </>
}

export default function TurnFilesLine({ files, isMobile, onOpenCodeFile, onResize }: {
  files: TurnFiles
  isMobile: boolean
  onOpenCodeFile?: OpenCodeFileHandler
  /** Runs before the list changes height. */
  onResize: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const listId = useId()
  const names = turnFileNames(files.items).join(t('timeline.changed.separator'))
  return <div data-turn-files className="min-w-0">
    <button type="button" data-turn-files-toggle aria-expanded={open} aria-controls={listId} onClick={() => { onResize(); setOpen(!open) }} className={`${TOGGLE} max-w-full py-1 ${isMobile ? 'min-h-11' : ''}`}>
      <ChevronRight size={13} aria-hidden="true" className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
      <span className="min-w-0 truncate">{t(files.count > 2 ? 'timeline.changed.more' : 'timeline.changed.files', { count: files.count, names })}</span>
    </button>
    {open && <div id={listId} data-turn-files-list className="ml-[13px] min-w-0 border-l border-fw-border py-1 pl-2">
      <TurnFileList files={files.items} isMobile={isMobile} onOpenCodeFile={onOpenCodeFile} onResize={onResize}
        note={t(files.count > files.items.length ? 'timeline.changed.noteLatest' : 'timeline.changed.note', { count: files.items.length })} />
    </div>}
  </div>
}
