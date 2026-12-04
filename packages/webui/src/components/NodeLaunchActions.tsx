import { Code2, SquareTerminal } from 'lucide-react'
import { getNodeTargetAvailability, type WebUiNodeTarget } from '../nodeTargets'
import { NODE_LAUNCH_SERVICE, nodeLaunchTitle, type NodeLaunchAction } from '../nodeLaunch'
import { useI18n } from '../i18n/react'

/** Opens Code or a new terminal on a Node at a path. */
export interface NodeLaunchHandlers {
  onOpenCode: (nodeId: string, path: string) => void
  onOpenTerminal: (nodeId: string, path: string) => void
}

const ICONS = { code: Code2, terminal: SquareTerminal }

/**
 * The Code and Terminal icon actions of a Node row, shared by the Sidebar's Nodes menu and System ›
 * Nodes. Each is disabled, with its reason in the tooltip, when the Node can't provide the service.
 */
export default function NodeLaunchActions({ node, path, onOpenCode, onOpenTerminal, className = '' }: NodeLaunchHandlers & {
  node: WebUiNodeTarget
  path: string
  className?: string
}) {
  useI18n()
  const button = (action: NodeLaunchAction) => {
    const Icon = ICONS[action]
    const available = getNodeTargetAvailability(node, NODE_LAUNCH_SERVICE[action]).available
    const title = nodeLaunchTitle(node, action, path)
    return (
      <button
        key={action}
        type="button"
        data-node-launch={action}
        // Not `disabled`, so the reason stays available as a tooltip and to keyboard focus.
        aria-disabled={!available || undefined}
        title={title}
        aria-label={title}
        onClick={event => {
          event.stopPropagation()
          if (!available) return
          if (action === 'code') onOpenCode(node.id, path)
          else onOpenTerminal(node.id, path)
        }}
        className="foxwarm-node-launch inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-fw-text-muted"
      >
        <Icon className="h-4 w-4" aria-hidden="true" />
      </button>
    )
  }
  return <span className={`inline-flex shrink-0 items-center gap-0.5 ${className}`} data-node-launch-actions={node.id}>{button('code')}{button('terminal')}</span>
}
