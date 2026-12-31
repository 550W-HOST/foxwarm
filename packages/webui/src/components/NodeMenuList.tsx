// The Node rows shared by the Sidebar's Nodes menu and the composer's Node picker: the filter, a
// row with the Node's name and status, its order, and Up/Down between them.
import { useRef, type ComponentPropsWithoutRef, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { NodeTargetStatus } from './StatusBadge'
import type { WebUiNodeTarget } from '../nodeTargets'
import { useI18n } from '../i18n/react'

export function NodeMenuFilter({ value, onChange, inputRef }: { value: string; onChange: (value: string) => void; inputRef?: Ref<HTMLInputElement> }) {
  const { t } = useI18n()
  return (
    <div className="shrink-0 p-2">
      <input
        ref={inputRef}
        type="search"
        value={value}
        onChange={event => onChange(event.target.value)}
        placeholder={t('nodes.filter')}
        aria-label={t('nodes.filter')}
        data-nodes-filter
        className="fw-field w-full px-2.5 py-1.5 text-fw-control placeholder:text-fw-text-muted"
      />
    </div>
  )
}

/** One Node. The name and status are one button; `children` are further actions beside it. */
export function NodeMenuRow({ node, tag, detail, mark, children, ...button }: {
  node: WebUiNodeTarget
  /** Beside the name, such as the current Session's tag. */
  tag?: ReactNode
  /** A muted second line. */
  detail?: ReactNode
  /** At the end of the button, such as a check. */
  mark?: ReactNode
  children?: ReactNode
} & Omit<ComponentPropsWithoutRef<'button'>, 'children'>) {
  const name = node.displayName || node.id
  return (
    <div className="fw-panel-row flex min-w-0 items-center gap-1.5 pr-1">
      <button
        type="button"
        data-nodes-row-name
        title={name === node.id ? node.id : `${name} (${node.id})`}
        {...button}
        className="flex min-h-fw-menu-item min-w-0 flex-1 items-center gap-1.5 rounded-fw-md px-2 py-1 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 disabled:cursor-not-allowed disabled:opacity-60"
      >
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate text-fw-control font-medium text-fw-text-strong">{name}</span>
            {tag}
          </span>
          {detail ? <span data-nodes-row-detail className="block truncate text-fw-small text-fw-text-muted">{detail}</span> : null}
        </span>
        <span className="shrink-0 text-fw-caption"><NodeTargetStatus node={node} /></span>
        {mark}
      </button>
      {children}
    </div>
  )
}

/**
 * Keeps rows where they were when the menu opened: a Node that connects or drops meanwhile changes
 * its status, not its place under the pointer, and one that appears goes last. The next opening
 * sorts again. Nothing is fixed until the first list is `loaded`.
 */
export function useSteadyNodeRows(rows: WebUiNodeTarget[], loaded: boolean): WebUiNodeTarget[] {
  const order = useRef<string[]>([])
  if (!loaded) return rows
  for (const node of rows) if (!order.current.includes(node.id)) order.current.push(node.id)
  return [...rows].sort((left, right) => order.current.indexOf(left.id) - order.current.indexOf(right.id))
}

/** Up and Down move between the filter and the Node names. */
export function moveNodeMenuFocus(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-nodes-filter], [data-nodes-row-name]:not(:disabled)')]
  const index = stops.indexOf(document.activeElement as HTMLElement)
  // From the panel itself, Down enters the list.
  if (index < 0 && (event.key === 'ArrowUp' || document.activeElement !== event.currentTarget)) return
  event.preventDefault()
  stops[(index + (event.key === 'ArrowDown' ? 1 : stops.length - 1)) % stops.length]?.focus()
}
