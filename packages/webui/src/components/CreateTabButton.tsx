import { useEffect, useRef, useState } from 'react'
import { ChevronDown, SquareTerminal } from 'lucide-react'
import NodeTargetSelect from './NodeTargetSelect'
import { getNodeTargetAvailability, MASTER_NODE_TARGET, preserveSelectedNodeTarget, type WebUiNodeTarget } from '../nodeTargets'
import { selectLauncherDraftNode } from '../launcherDraft'
import TerminalList, { type TerminalListOptions } from './TerminalList'
import { listenForFocusIntoFrame } from './menuPositioning'
import { useI18n } from '../i18n/react'
import { tooltip } from '../tooltip'

interface CreateTabButtonProps {
  /** Null when no listed Node can host a terminal and the runtime offers no master. */
  defaultNodeId: string | null
  defaultPath: string
  onCreate: (options: { nodeId: string; path: string }) => void
  nodeTargets?: readonly WebUiNodeTarget[]
  nodeTargetsError?: string
  onRefreshNodeTargets?: () => void
  inlineOptions?: boolean
  onCancel?: () => void
  /** Running terminals listed below the new-terminal form. */
  terminalList?: TerminalListOptions
  /** No listed Node can host a terminal: the form gives way to how to get one. */
  noTerminalNode?: boolean
}

export default function CreateTabButton({ defaultNodeId, defaultPath, onCreate, nodeTargets, nodeTargetsError, onRefreshNodeTargets, inlineOptions = false, onCancel, terminalList, noTerminalNode = false }: CreateTabButtonProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(inlineOptions)
  const [nodeId, setNodeId] = useState(defaultNodeId ?? '')
  const [path, setPath] = useState(defaultPath || '')
  const rootRef = useRef<HTMLDivElement | null>(null)
  const refreshTerminalsRef = useRef(terminalList?.onRefresh)
  refreshTerminalsRef.current = terminalList?.onRefresh

  // Inline options are already open when they mount.
  useEffect(() => {
    if (open) refreshTerminalsRef.current?.()
  }, [open])

  useEffect(() => {
    setNodeId(defaultNodeId ?? '')
  }, [defaultNodeId])

  useEffect(() => {
    setPath(defaultPath || '')
  }, [defaultPath])

  useEffect(() => {
    if (!open || inlineOptions) return

    const handleClickOutside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    const stopFrameFocus = listenForFocusIntoFrame(() => setOpen(false))
    return () => { stopFrameFocus(); document.removeEventListener('mousedown', handleClickOutside) }
  }, [open, inlineOptions])

  const label = t('chat.header.terminal')
  const baseClass = 'bg-fw-neutral-surface text-fw-text hover:bg-fw-hover dark:bg-fw-surface-raised/60 dark:text-fw-text-strong dark:hover:bg-fw-hover'
  const availableTargets = nodeTargets || [MASTER_NODE_TARGET]
  const selectedTarget = nodeId ? preserveSelectedNodeTarget(availableTargets, nodeId).find(node => node.id === nodeId) : undefined
  const selectedAvailability = selectedTarget ? getNodeTargetAvailability(selectedTarget, 'vscode-pty') : { available: false, reason: t('nodes.reason.unavailable') }
  const customCreateAvailable = !!nodeId && (nodeTargets ? selectedAvailability.available : true)
  const defaultTarget = defaultNodeId ? preserveSelectedNodeTarget(availableTargets, defaultNodeId).find(node => node.id === defaultNodeId) : undefined
  const defaultAvailability = defaultTarget ? getNodeTargetAvailability(defaultTarget, 'vscode-pty') : { available: false, reason: noTerminalNode ? t('workbench.terminal.noNode') : t('nodes.reason.unavailable') }
  const defaultCreateAvailable = !!defaultNodeId && (nodeTargets ? defaultAvailability.available : true)

  const handleDefaultCreate = () => {
    if (defaultCreateAvailable && defaultNodeId) onCreate({ nodeId: defaultNodeId, path: defaultPath || '/' })
  }

  const handleCustomCreate = () => {
    if (!customCreateAvailable) return
    onCreate({ nodeId, path: path || '/' })
    setOpen(false)
  }

  const toggleOptions = () => {
    setOpen((value) => {
      if (!value) onRefreshNodeTargets?.()
      return !value
    })
  }

  const handleNodeChange = (nextNodeId: string) => {
    const nextDraft = selectLauncherDraftNode({ nodeId, path }, nextNodeId)
    if (nextDraft.nodeId === nodeId) return
    setNodeId(nextDraft.nodeId)
    setPath(nextDraft.path)
  }

  return (
    <div className="relative" ref={rootRef}>
      {!inlineOptions && <div className="flex w-full items-stretch gap-1">
        <button
          onClick={handleDefaultCreate}
          disabled={!defaultCreateAvailable}
          className={`inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-fw-border-strong px-3 py-2 text-sm font-medium transition-colors ${baseClass}`}
          {...tooltip({ detail: defaultCreateAvailable ? undefined : defaultAvailability.reason })}
        >
          <SquareTerminal className="h-4 w-4" />
          <span>{label}</span>
        </button>
        <button
          onClick={toggleOptions}
          className={`inline-flex items-center justify-center rounded-lg border border-fw-border-strong px-2 transition-colors ${baseClass}`}
          aria-label={terminalList ? t('workbench.create.terminals') : t('workbench.create.customTerminalTab')} data-tooltip
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          <ChevronDown className={`h-4 w-4 transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      </div>}

      {open && (
        <div className={inlineOptions ? 'min-w-0' : 'absolute left-0 top-full z-50 mt-2 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-fw-border bg-fw-surface p-3 shadow-xl dark:border-fw-border dark:bg-fw-surface'}>
          {!inlineOptions && <div className="text-sm font-semibold text-fw-text-strong">{t('workbench.create.terminalTab')}</div>}
          {noTerminalNode ? <p data-terminal-no-node className="mt-2 text-sm text-fw-text-muted">{t('workbench.terminal.noNode')}</p> : <div className="mt-3 space-y-3">
            {nodeTargets && <div>
              <label className="mb-1 block text-xs font-medium uppercase tracking-wide text-fw-text-muted">{t('chat.codeLaunch.node')}</label>
              <NodeTargetSelect
                value={nodeId}
                nodes={availableTargets}
                requiredService="vscode-pty"
                onChange={handleNodeChange}
              />
              {nodeTargetsError && <div className="mt-1 text-xs text-fw-danger dark:text-fw-danger">{nodeTargetsError}</div>}
              {!selectedAvailability.available && !nodeTargetsError && (
                <div className="mt-1 text-xs text-fw-warning dark:text-fw-warning">{t('chat.codeLaunch.selectedUnavailable', { reason: selectedAvailability.reason || '' })}</div>
              )}
            </div>}
            <div>
              <label className="mb-1 block text-xs font-medium uppercase tracking-wide text-fw-text-muted">{t('nodes.path')}</label>
              <input
                value={path}
                onChange={(event) => setPath(event.target.value)}
                placeholder="/tmp"
                className="w-full rounded-lg border border-fw-border-strong bg-fw-surface px-3 py-2 text-sm text-fw-text-strong dark:border-fw-border-strong dark:bg-fw-canvas dark:text-fw-text-strong"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => { setOpen(false); onCancel?.() }}
                className="rounded-lg border border-fw-border-strong px-3 py-2 text-sm text-fw-text hover:bg-fw-hover dark:text-fw-text dark:hover:bg-fw-hover"
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={handleCustomCreate}
                disabled={!customCreateAvailable}
                className="rounded-lg bg-fw-accent px-3 py-2 text-sm text-fw-accent-text hover:bg-fw-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('workbench.create.createTab')}
              </button>
            </div>
          </div>}
          {terminalList && !noTerminalNode && (
            <div className={`mt-3 border-t border-fw-border pt-3 ${inlineOptions ? '' : '-mx-1 px-1'}`}>
              <TerminalList
                terminals={terminalList.terminals}
                openTerminalIds={terminalList.openTerminalIds}
                onOpen={(terminal) => {
                  if (!inlineOptions) setOpen(false)
                  terminalList.onOpen(terminal)
                }}
                onKill={terminalList.onKill}
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
}