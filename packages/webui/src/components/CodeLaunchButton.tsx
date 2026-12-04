import { useEffect, useState } from 'react'
import { normalizeCodePath } from '../vscodeWeb'
import NodeTargetSelect from './NodeTargetSelect'
import { getNodeTargetAvailability, preserveSelectedNodeTarget, type WebUiNodeTarget } from '../nodeTargets'
import { selectLauncherDraftNode } from '../launcherDraft'
import { newWindowCopy, useAppWindow } from '../appWindow'
import { useI18n } from '../i18n/react'

interface CodeLaunchButtonProps {
  path: string
  nodeId: string
  /** Without a master Node there is no default target: Code opens only a chosen, available Node. */
  nodeRequired?: boolean
  nodeTargets: readonly WebUiNodeTarget[]
  nodeTargetsError?: string
  openInNewWindow: boolean
  onOpen: (nodeId: string, path: string) => void
  onNodeChange: (nodeId: string) => void
  onPathChange: (path: string) => void
  onOpenInNewWindowChange: (enabled: boolean) => void
  onCancel?: () => void
}

/** The mobile Code tool's form: a Node and path, remembered between launches. */
export default function CodeLaunchButton({
  path,
  nodeId,
  nodeRequired = false,
  nodeTargets,
  nodeTargetsError,
  openInNewWindow,
  onOpen,
  onNodeChange,
  onPathChange,
  onOpenInNewWindowChange,
  onCancel,
}: CodeLaunchButtonProps) {
  const { t } = useI18n()
  const [draftPath, setDraftPath] = useState(path)
  const [draftNodeId, setDraftNodeId] = useState(nodeId)
  const [pathError, setPathError] = useState('')
  const copy = newWindowCopy(useAppWindow())

  // Without a default target, a suggestion that is no longer listed (master before the runtime's
  // roots answered) gives way to the current one even while the options are open.
  useEffect(() => {
    if (nodeRequired && !nodeTargets.some(node => node.id === draftNodeId)) setDraftNodeId(nodeId)
  }, [draftNodeId, nodeId, nodeRequired, nodeTargets])

  const selectedTarget = preserveSelectedNodeTarget(nodeTargets, draftNodeId).find(node => node.id === draftNodeId)
  const selectedAvailability = selectedTarget ? getNodeTargetAvailability(selectedTarget, 'vscode-fs') : { available: false, reason: t('nodes.reason.unavailable') }

  const noNodes = nodeRequired && nodeTargets.length === 0
  const submit = () => {
    if (noNodes || !selectedAvailability.available) return
    const normalized = normalizeCodePath(draftPath)
    if (!normalized) {
      setPathError(t('nodes.pathInvalid'))
      return
    }
    setPathError('')
    onNodeChange(draftNodeId)
    onPathChange(normalized)
    onOpen(draftNodeId, normalized)
  }

  const handleNodeChange = (nextNodeId: string) => {
    const nextDraft = selectLauncherDraftNode({ nodeId: draftNodeId, path: draftPath }, nextNodeId)
    if (nextDraft.nodeId === draftNodeId) return
    setDraftNodeId(nextDraft.nodeId)
    setDraftPath(nextDraft.path)
    setPathError('')
  }

  return (
    <div className="min-w-0">
      <div className="mt-3 space-y-3">
        <div>
          <label className="mb-1 block text-xs font-medium uppercase tracking-wide text-fw-text-muted">{t('chat.codeLaunch.node')}</label>
          {noNodes ? <div className="text-sm text-fw-text-muted">{t('chat.codeLaunch.noNodes')}</div> : <NodeTargetSelect
            value={draftNodeId}
            nodes={nodeTargets}
            requiredService="vscode-fs"
            onChange={handleNodeChange}
          />}
          {nodeTargetsError && <div className="mt-1 text-xs text-fw-danger dark:text-fw-danger">{nodeTargetsError}</div>}
          {!noNodes && !selectedAvailability.available && !nodeTargetsError && (
            <div className="mt-1 text-xs text-fw-warning dark:text-fw-warning">{t('chat.codeLaunch.selectedUnavailable', { reason: selectedAvailability.reason || '' })}</div>
          )}
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium uppercase tracking-wide text-fw-text-muted">{t('nodes.path')}</label>
          <input
            value={draftPath}
            onChange={(event) => {
              setDraftPath(event.target.value)
              setPathError('')
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submit()
            }}
            placeholder="/"
            aria-invalid={pathError ? 'true' : undefined}
            className="w-full rounded-lg border border-fw-border-strong bg-fw-surface px-3 py-2 text-sm text-fw-text-strong dark:border-fw-border-strong dark:bg-fw-canvas dark:text-fw-text-strong"
          />
          {pathError && <div className="mt-1 text-xs text-fw-danger dark:text-fw-danger">{pathError}</div>}
        </div>
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg px-1 py-1 text-sm text-fw-text-strong">
          <span>{copy.codeOption}</span>
          <input
            type="checkbox"
            checked={openInNewWindow}
            onChange={(event) => onOpenInNewWindowChange(event.target.checked)}
            className="h-4 w-4 rounded border-fw-border-strong text-fw-accent"
          />
        </label>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => onCancel?.()}
            className="rounded-lg border border-fw-border-strong px-3 py-2 text-sm text-fw-text hover:bg-fw-hover dark:text-fw-text dark:hover:bg-fw-hover"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!selectedAvailability.available}
            className="rounded-lg bg-fw-accent px-3 py-2 text-sm text-fw-accent-text hover:bg-fw-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('nodes.openCode')}
          </button>
        </div>
      </div>
    </div>
  )
}
