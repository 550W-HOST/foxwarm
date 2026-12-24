// The desktop Chat header's second line: the parent Session link, the Session ID, the current Node
// and the working directory.
import { useRef, useState } from 'react'
import { ArrowUp, Code2, Server, ServerOff, SquareTerminal } from 'lucide-react'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import type { NodeLaunchHandlers } from './NodeLaunchActions'
import { getNodeTargetAvailability, isEditorWorkspaceNode, missingNodeTarget, normalizeNodeId, type WebUiNodeTarget } from '../nodeTargets'
import { NODE_LAUNCH_SERVICE, nodeLaunchTitle } from '../nodeLaunch'
import { useI18n } from '../i18n/react'
import { useNodeDirectoryState, useSessionNodeProblem } from '../useNodeDirectory'

/** Opens Code or a terminal on the Session's Node from the Node label. */
export interface ChatHeaderNodeLaunch extends NodeLaunchHandlers {
  /** The Node's directory entry; undefined while the directory doesn't list it. */
  resolveNode: (nodeId: string) => WebUiNodeTarget | undefined
  /** Reloads the Node directory; the menu calls it when it opens, as the Nodes menu does. */
  onRefresh?: () => void
}

export interface ChatHeaderParent {
  id: string
  /** The parent's display name, or its ID when the name isn't known. */
  label: string
  /** Opens the parent as the Sidebar would; without it the parent is shown as text. */
  onOpen?: () => void
}

interface ChatHeaderSubtitleProps {
  sessionId: string
  cwd?: string | null
  nodeId?: string | null
  parent?: ChatHeaderParent | null
  nodeLaunch?: ChatHeaderNodeLaunch
  /** Saves a new working directory; an empty one returns to the Node's default. Without it the path is text. */
  onChangeCwd?: (cwd: string) => Promise<void>
}

const separator = <span aria-hidden="true" className="shrink-0 text-fw-text-subtle">·</span>

export default function ChatHeaderSubtitle({ sessionId, cwd, nodeId, parent, nodeLaunch, onChangeCwd }: ChatHeaderSubtitleProps) {
  const { t } = useI18n()
  const [menu, setMenu] = useState<{ anchor: HTMLElement; keyboard: boolean } | null>(null)
  const menuAnchor = menu?.anchor ?? null
  const nodeButtonRef = useRef<HTMLButtonElement>(null)
  const launchedRef = useRef(false)
  const directory = typeof cwd === 'string' && cwd.trim() ? cwd : null
  const node = nodeId ? normalizeNodeId(nodeId) : null
  const listed = node && nodeLaunch ? nodeLaunch.resolveNode(node) : undefined
  const target = node && nodeLaunch ? (listed ?? missingNodeTarget(node)) : null
  const directoryState = useNodeDirectoryState()
  const nodeName = target && target.displayName && target.displayName !== target.id ? target.displayName : node
  // A remote Node that can't run tools says so in words; master is the Main server itself, and
  // nothing is claimed before the directory has answered. Members have no directory.
  const { problem } = useSessionNodeProblem(sessionId, nodeLaunch ? node : null, directoryState)
  const nodeTitle = node ? t(problem ? 'chat.header.nodeProblem' : 'chat.header.node', { node: target && nodeName !== node ? `${nodeName} (${node})` : node, problem: problem ?? '' }) : ''
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [cwdError, setCwdError] = useState('')
  const pathButtonRef = useRef<HTMLButtonElement>(null)
  const startEditing = () => { setDraft(directory ?? ''); setCwdError(''); setEditing(true) }
  const stopEditing = (focus: boolean) => {
    setEditing(false); setCwdError('')
    if (focus) window.setTimeout(() => pathButtonRef.current?.focus({ preventScroll: true }), 0)
  }
  const saveCwd = async () => {
    if (!onChangeCwd || saving) return
    const next = draft.trim()
    if (next === (directory ?? '')) return stopEditing(true)
    setSaving(true); setCwdError('')
    try {
      await onChangeCwd(next)
      stopEditing(true)
    } catch (error) {
      setCwdError(error instanceof Error ? error.message : t('chat.header.cwdFailed'))
    } finally {
      setSaving(false)
    }
  }

  const menuEntries: ContextMenuEntry[] = []
  // Code and Terminal can't open in an editor project.
  if (target && nodeLaunch && !isEditorWorkspaceNode(directoryState.nodes, target.id)) {
    const path = directory || '/'
    const launch = (action: 'code' | 'terminal') => {
      const available = getNodeTargetAvailability(target, NODE_LAUNCH_SERVICE[action]).available
      return {
        key: action,
        label: nodeLaunchTitle(target, action, path),
        icon: action === 'code' ? <Code2 className="h-4 w-4" /> : <SquareTerminal className="h-4 w-4" />,
        disabled: !available,
        onSelect: () => {
          // The opened Code or terminal takes focus; closing the menu must not pull it back.
          launchedRef.current = true
          if (action === 'code') nodeLaunch.onOpenCode(target.id, path)
          else nodeLaunch.onOpenTerminal(target.id, path)
        },
      }
    }
    menuEntries.push(launch('code'), launch('terminal'))
  }

  const openMenu = (anchor: HTMLElement, keyboard: boolean) => {
    nodeLaunch?.onRefresh?.()
    setMenu({ anchor, keyboard })
  }

  const NodeIcon = problem ? ServerOff : Server
  const nodeContent = <>
    <NodeIcon className={`h-3 w-3 shrink-0 self-center ${problem ? 'text-fw-warning' : ''}`} aria-hidden="true" />
    <span className="min-w-0 truncate">{nodeName}</span>
    {problem && <span data-session-header-node-status className="shrink-0 font-sans font-medium text-fw-warning">{problem}</span>}
  </>
  // The chip keeps its full name while there is room; once the cwd is gone it shrinks with the
  // parent and the ID (weighted so a long Node name gives way first), never below its icon.
  const nodeClass = 'inline-flex min-w-[2.25rem] max-w-[14rem] shrink-[4] items-baseline gap-1 rounded-md border border-fw-border px-1.5 py-px font-mono text-[11px] leading-4 text-fw-text dark:border-fw-border-strong'

  return (
    // Everything sits on one text baseline: the parent's sans label, the monospace ID and path
    // and the smaller chip text have different font metrics, so centring their boxes would not
    // line the text up. Icons centre on their own item instead.
    <span data-session-header-subtitle className="flex h-5 min-w-0 items-baseline gap-1.5 text-[12px] leading-4">
      {parent && <>
        {parent.onOpen ? (
          <button
            type="button"
            data-session-header-parent={parent.id}
            onClick={parent.onOpen}
            title={t('chat.header.parent', { name: parent.label })}
            aria-label={t('chat.header.parent', { name: parent.label })}
            className="inline-flex min-w-[3rem] max-w-[16rem] shrink items-baseline gap-0.5 rounded text-fw-text hover:text-fw-accent hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40"
          >
            <ArrowUp className="h-3.5 w-3.5 shrink-0 self-center" aria-hidden="true" />
            <span className="min-w-0 truncate">{parent.label}</span>
          </button>
        ) : (
          <span data-session-header-parent={parent.id} title={t('chat.header.parent', { name: parent.label })} className="inline-flex min-w-[3rem] max-w-[16rem] shrink items-baseline gap-0.5 text-fw-text">
            <ArrowUp className="h-3.5 w-3.5 shrink-0 self-center" aria-hidden="true" />
            <span className="min-w-0 truncate">{parent.label}</span>
          </span>
        )}
        {separator}
      </>}
      <span className="min-w-[3rem] shrink-[2] truncate font-mono">{t('chat.header.sessionSubtitle', { sessionId })}</span>
      {(node || directory || onChangeCwd) && separator}
      {node && (menuEntries.length ? (
        <button
          ref={nodeButtonRef}
          type="button"
          data-session-header-node={node}
          data-node-status={problem ? 'problem' : undefined}
          aria-haspopup="menu"
          aria-expanded={!!menuAnchor}
          title={nodeTitle}
          aria-label={nodeTitle}
          // The menu leaves presses on this button to its click, which toggles it.
          onClick={event => {
            // A keyboard-activated click has no pointer position (detail 0).
            if (menuAnchor) setMenu(null)
            else openMenu(event.currentTarget, event.detail === 0)
          }}
          onKeyDown={event => {
            if (event.key !== 'ArrowDown' || menuAnchor) return
            event.preventDefault()
            openMenu(event.currentTarget, true)
          }}
          className={`${nodeClass} hover:bg-fw-hover hover:text-fw-text-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 ${menuAnchor ? 'bg-fw-hover text-fw-text-strong' : ''}`}
        >
          {nodeContent}
        </button>
      ) : (
        <span data-session-header-node={node} data-node-status={problem ? 'problem' : undefined} title={nodeTitle} className={nodeClass}>{nodeContent}</span>
      ))}
      {/* The directory takes only the remaining width (zero basis), so the parent and the ID keep
          their full text until the directory is gone; any shrink at all would ellipsize them. */}
      {editing ? (
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <input
            data-session-header-cwd-input
            autoFocus
            value={draft}
            disabled={saving}
            onChange={event => { setDraft(event.target.value); setCwdError('') }}
            onKeyDown={event => {
              if (event.key === 'Enter') { event.preventDefault(); void saveCwd() }
              else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); stopEditing(true) }
            }}
            onBlur={() => { if (!saving) stopEditing(false) }}
            placeholder={t('chat.header.cwdPlaceholder')}
            aria-label={t('chat.header.cwdLabel')}
            aria-invalid={cwdError ? true : undefined}
            spellCheck={false}
            autoComplete="off"
            className={`h-5 min-w-[8rem] flex-1 self-center rounded-fw-sm border bg-fw-surface px-1 font-mono text-[12px] leading-4 text-fw-text-strong outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 ${cwdError ? 'border-fw-danger' : 'border-fw-border-strong'}`}
          />
          {cwdError && <span role="alert" className="min-w-0 max-w-[40%] truncate text-fw-danger" title={cwdError}>{cwdError}</span>}
        </span>
      ) : onChangeCwd ? (
        <button
          ref={pathButtonRef}
          type="button"
          data-session-header-cwd
          onClick={startEditing}
          title={directory ? t('chat.header.cwdEdit', { cwd: directory }) : t('chat.header.cwdSet')}
          aria-label={directory ? t('chat.header.cwdEdit', { cwd: directory }) : t('chat.header.cwdSet')}
          className={`min-w-0 flex-1 truncate rounded-fw-sm text-left hover:text-fw-text-strong hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 ${directory ? 'font-mono' : 'text-fw-text-subtle'}`}
        >
          {directory ?? t('chat.header.cwdDefault')}
        </button>
      ) : directory && <span className="min-w-0 flex-1 truncate font-mono" title={directory}>{directory}</span>}
      {menuEntries.length > 0 && <ContextMenu
        open={!!menuAnchor}
        anchor={menuAnchor}
        preferredPlacement="bottom-start"
        focusOnOpen={menu?.keyboard}
        trigger={menuAnchor}
        entries={menuEntries}
        onClose={() => {
          setMenu(null)
          const launched = launchedRef.current
          launchedRef.current = false
          if (!launched && nodeButtonRef.current?.isConnected) nodeButtonRef.current.focus({ preventScroll: true })
        }}
      />}
    </span>
  )
}
