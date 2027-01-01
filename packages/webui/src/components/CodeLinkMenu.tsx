import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, Code2, Copy, Download, ExternalLink, Eye } from 'lucide-react'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import FileViewerDialog, { fileMediaKind } from './FileViewerDialog'
import { copyTextToClipboard } from '../clipboard'
import { readCodeLink, type CodeLinkActivate, type CodeLinkData, type OpenCodeFileHandler } from './CodeFileLink'
import { CODE_READ_LIMIT_BYTES, downloadNodeFile, fileBaseName, mainServerPreviewUrl, nativeFilePath, nodeDownloadOverLimit, nodeFileUrl, overReadLimit, rawFileViewAvailable, statNodeFile, type NodeFileRef, type NodeFileStat } from '../nodeFiles'
import { openRawFile } from '../iosApp'
import { formatCount } from '../i18n/format'
import { normalizeCodePath } from '../vscodeWeb'
import { useI18n } from '../i18n/react'
import type { DocumentQuote } from '../messageQuote'
import { AGENT_FILES_WORKSPACE } from '../../../shared/src/codeFileTarget'

const stopPropagation = (event: { stopPropagation: () => void }) => event.stopPropagation()

/** The reason an action over Code's read limit is unavailable. */
const overLimitReason = (t: ReturnType<typeof useI18n>['t']) => t('fileViewer.overLimit', { limit: `${formatCount(CODE_READ_LIMIT_BYTES / 1024 / 1024)} MB` })

/** A menu label with the reason its item is disabled under it. */
const withReason = (label: string, reason: string | null) => reason
  ? <span className="flex min-w-0 flex-col"><span>{label}</span><span className="text-xs text-fw-text-muted" data-context-menu-reason>{reason}</span></span>
  : label

type OpenMenu = { anchor: HTMLElement; link: CodeLinkData; file: NodeFileRef | null; keyboard: boolean }

const fileOf = (link: CodeLinkData): NodeFileRef | null => {
  const path = link.target ? normalizeCodePath(link.target.resolvedPath) : null
  return link.target && path ? { nodeId: link.target.nodeId, path } : null
}

/** The file a Code link names. */
export const linkedFile = (anchor: HTMLElement): NodeFileRef | null => {
  const link = readCodeLink(anchor)
  return link && fileOf(link)
}

/**
 * The file-link menu shared by reply file links and expanded tool paths
 * ([D-webui-file-link-menu]): View, Open in Code, Download, Copy path and Open in a new tab for a
 * file; Open in Code and Copy path for a directory. `activate` is undefined without an app Code
 * handler; `element` renders the menu and the viewer it opens.
 */
export function useCodeLinkMenu(onOpen: OpenCodeFileHandler | undefined): { activate: CodeLinkActivate | undefined; element: ReactNode } {
  const [menu, setMenu] = useState<OpenMenu | null>(null)
  const [viewing, setViewing] = useState<{ file: NodeFileRef; size?: number; anchor: HTMLElement; line?: number } | null>(null)
  const activate = useCallback<CodeLinkActivate>((anchor, keyboard) => {
    const link = readCodeLink(anchor)
    if (link) setMenu({ anchor, link, file: fileOf(link), keyboard })
  }, [])
  // The menu and viewer are portaled; their clicks must not reach the card or reply around the link.
  // Tab leaves a menu opened over a file viewer for the link, as menus do, instead of moving focus
  // to the page behind the viewer.
  const leaveMenuOnTab = (event: React.KeyboardEvent) => {
    if (event.key !== 'Tab' || !menu?.anchor.closest('[data-file-viewer]') || !(event.target as Element).closest?.('[role="menu"]')) return
    event.preventDefault()
    setMenu(null)
    menu.anchor.focus({ preventScroll: true })
  }
  const element = (menu || viewing) && <span className="contents" onClick={stopPropagation} onKeyDown={leaveMenuOnTab}>
    {menu && <CodeLinkMenu key={`${menu.link.target?.nodeId}\n${menu.link.target?.resolvedPath}\n${menu.link.label}`} menu={menu} onOpen={onOpen}
      onView={(file, size) => setViewing({ file, size, anchor: menu.anchor, line: menu.link.lines?.startLine })}
      onClose={() => setMenu(null)} />}
    {viewing && <NodeFileViewer file={viewing.file} size={viewing.size} line={viewing.line} returnFocus={viewing.anchor} onOpenCodeFile={onOpen} onClose={() => setViewing(null)} />}
  </span>
  return { activate: onOpen ? activate : undefined, element }
}

function CodeLinkMenu({ menu, onOpen, onView, onClose }: {
  menu: OpenMenu
  onOpen: OpenCodeFileHandler | undefined
  onView: (file: NodeFileRef, size?: number) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const { anchor, link, file, keyboard } = menu
  // Until the Node answers, file actions are present but disabled; a directory drops them.
  const [stat, setStat] = useState<NodeFileStat | null>(null)
  const [copied, setCopied] = useState(false)
  const [download, setDownload] = useState<'idle' | 'pending' | string>('idle')
  const request = useRef<AbortController | null>(null)
  const closeTimer = useRef<number | null>(null)
  useEffect(() => {
    if (!file) return
    const controller = new AbortController()
    statNodeFile(file, controller.signal).then(result => { if (!controller.signal.aborted) setStat(result) }, () => {})
    return () => controller.abort()
  }, [file?.nodeId, file?.path])
  // Dismissing the menu cancels a download that is still being signed.
  useEffect(() => () => {
    request.current?.abort()
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
  }, [])
  const close = useCallback(() => {
    onClose()
    // Keyboard users return to the link; a pointer press elsewhere keeps its own focus.
    const active = document.activeElement
    if (anchor.isConnected && (!active || active === document.body || active.closest('[role="menu"]'))) anchor.focus({ preventScroll: true })
  }, [anchor, onClose])
  const path = file ? nativeFilePath(file.path) : /^(?:\/|[A-Za-z]:[\\/])/.test(link.label) ? link.label : null
  const isDirectory = stat?.kind === 'directory'
  const pending = !!file && stat === null
  // Over Code's read limit, Download on another Node and Open in new tab would fail: they stay
  // in the menu, disabled, with the reason.
  const downloadBlocked = !!file && nodeDownloadOverLimit(file, stat?.size) ? overLimitReason(t) : null
  const newTabBlocked = overReadLimit(stat?.size) ? overLimitReason(t) : null
  const entries = useMemo<ContextMenuEntry[]>(() => {
    const fileEntries = (key: 'view' | 'download' | 'newTab'): ContextMenuEntry[] => !file || isDirectory ? [] : key === 'view'
      ? [{ key, label: t('fileViewer.link.view'), icon: <Eye size={15} />, disabled: pending, onSelect: () => onView(file, stat?.size) }]
      : key === 'download'
        ? [{
            key, icon: <Download size={15} />, keepOpen: true, danger: download !== 'idle' && download !== 'pending',
            label: download === 'pending' ? t('fileViewer.link.downloading') : download !== 'idle' ? download : withReason(t('fileViewer.link.download'), downloadBlocked),
            disabled: pending || download === 'pending' || !!downloadBlocked,
            onSelect: () => {
              const controller = new AbortController()
              request.current = controller
              setDownload('pending')
              downloadNodeFile(file, controller.signal).then(() => { if (!controller.signal.aborted) close() }, error => {
                if (!controller.signal.aborted) setDownload(error instanceof Error && error.message ? error.message : t('timeline.files.downloadUnavailable'))
              })
            },
          }]
        : !rawFileViewAvailable() ? []
        : [{ key, label: withReason(t('fileViewer.link.newTab'), newTabBlocked), icon: <ExternalLink size={15} />, disabled: pending || !!newTabBlocked, onSelect: () => openRawFile(nodeFileUrl(file, { inline: true }), fileBaseName(file.path)) }]
    return [
      ...fileEntries('view'),
      { key: 'code', label: t('fileViewer.link.openInCode'), icon: <Code2 size={15} />, disabled: !onOpen, onSelect: () => onOpen?.(link.label, link.lines, link.target) },
      ...fileEntries('download'),
      ...(path ? [{
        key: 'copy', keepOpen: true, icon: copied ? <Check size={15} /> : <Copy size={15} />,
        label: copied ? t('common.copied') : t('fileViewer.link.copyPath'),
        onSelect: () => {
          void copyTextToClipboard(path).then(() => {
            setCopied(true)
            closeTimer.current = window.setTimeout(close, 700)
          }, () => {})
        },
      }] : []),
      ...fileEntries('newTab'),
    ]
  }, [file, isDirectory, pending, stat, download, downloadBlocked, newTabBlocked, copied, path, link, onOpen, onView, close, t])
  return <ContextMenu open anchor={anchor} preferredPlacement="bottom-start" focusOnOpen={keyboard} entries={entries} onClose={close} />
}

/**
 * The shared viewer for a file on a Node, reached through Code's read route. File links in its
 * rendered Markdown resolve against the file's directory and open the same menu, whose View opens
 * a further viewer above this one; Open in Code closes the viewers so Code is in view.
 */
export function NodeFileViewer({ file, size, line, returnFocus, onOpenCodeFile, onOpenInCode, reveal, onClose }: { /** The quoted part to show on opening. */ reveal?: DocumentQuote & { quote: string }; file: NodeFileRef; size?: number; line?: number; returnFocus?: HTMLElement | null; onOpenCodeFile?: OpenCodeFileHandler; onOpenInCode?: () => void; onClose: () => void }) {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const openInCode = useMemo<OpenCodeFileHandler | undefined>(() => onOpenCodeFile && ((label, lines, target) => {
    onOpenCodeFile(label, lines, target)
    onCloseRef.current()
  }), [onOpenCodeFile])
  const links = useCodeLinkMenu(openInCode)
  const base = useMemo(() => ({ nodeId: file.nodeId, cwd: file.path.replace(/\/[^/]*$/, '') || '/' }), [file.nodeId, file.path])
  const [download, setDownload] = useState<{ pending: boolean; error: string }>({ pending: false, error: '' })
  const noteSource = useMemo(() => ({ file: nativeFilePath(file.path), ...(file.nodeId === AGENT_FILES_WORKSPACE ? {} : { node: file.nodeId }) }), [file.nodeId, file.path])
  const { t } = useI18n()
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const onDownload = () => {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setDownload({ pending: true, error: '' })
    downloadNodeFile(file, controller.signal).then(() => {
      if (!controller.signal.aborted) setDownload({ pending: false, error: '' })
    }, error => {
      if (!controller.signal.aborted) setDownload({ pending: false, error: error instanceof Error && error.message ? error.message : t('timeline.files.downloadUnavailable') })
    }).finally(() => { if (request.current === controller) request.current = null })
  }
  // The read route's own 413 counts like a stat over the limit: the file may have grown since.
  const [readTooLarge, setReadTooLarge] = useState(false)
  const url = nodeFileUrl(file)
  const name = fileBaseName(file.path)
  // Video and audio play from the Main server's path download, which has no size limit, or from
  // the read route's inline view on other Nodes; both answer byte ranges.
  const media = fileMediaKind(name) !== null
  const previewUrl = !media ? undefined : file.nodeId === 'master' ? mainServerPreviewUrl(file) : nodeFileUrl(file, { inline: true })
  const tooLarge = overReadLimit(size)
  const downloadBlocked = file.nodeId !== 'master' && (readTooLarge || tooLarge)
  return <FileViewerDialog title={name} subtitle={nativeFilePath(file.path)} copyPath={nativeFilePath(file.path)} returnFocus={returnFocus}
    content={{ kind: 'file', url, size, previewUrl, overReadLimit: tooLarge && !(media && file.nodeId === 'master') }}
    openHref={rawFileViewAvailable() && !tooLarge && !readTooLarge ? nodeFileUrl(file, { inline: true }) : undefined}
    onDownload={onDownload} downloadPending={download.pending} downloadError={download.error}
    downloadUnavailable={downloadBlocked ? overLimitReason(t) : undefined} onReadTooLarge={() => setReadTooLarge(true)}
    markdownLinks={{ base, activate: links.activate }} overlays={links.element} onOpenInCode={onOpenInCode} revealLine={line} reveal={reveal} noteSource={noteSource} onClose={onClose} />
}
