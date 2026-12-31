import { SquareTerminal, X } from 'lucide-react'
import { terminalShellName, type TerminalRegistryRecord } from '../terminalRegistry'
import { formatAge } from '../i18n'
import { useI18n } from '../i18n/react'

export interface TerminalListOptions {
  /** Running terminals across Nodes; null until the first list arrives. */
  terminals: readonly TerminalRegistryRecord[] | null
  /** Terminals shown by a tab of this window. */
  openTerminalIds: ReadonlySet<string>
  onOpen: (terminal: TerminalRegistryRecord) => void
  onKill: (terminal: TerminalRegistryRecord) => void
  onRefresh: () => void
}

/**
 * Number of running terminals beside an entry, like the Session group counts; nothing at zero or
 * before the first list. `icon` says what is counted where the entry isn't named Terminal.
 */
export function RunningTerminalCount({ terminals, icon, className = '' }: { terminals: readonly TerminalRegistryRecord[] | null | undefined; icon?: boolean; className?: string }) {
  const { t } = useI18n()
  const count = terminals?.length ?? 0
  if (count <= 0) return null
  return (
    <span data-running-terminal-count={count} className={`inline-flex shrink-0 items-center gap-0.5 text-xs font-normal tabular-nums text-fw-text-muted ${className}`}>
      {icon && <SquareTerminal className="h-3 w-3" aria-hidden="true" />}
      <span aria-hidden="true">{count}</span>
      <span className="sr-only">{t('nodes.terminals.count', { count })}</span>
    </span>
  )
}

/** Running terminals with open and kill actions. Controls stay visible for touch use. */
export default function TerminalList({ terminals, openTerminalIds, onOpen, onKill }: Omit<TerminalListOptions, 'onRefresh'>) {
  const { t } = useI18n()
  const now = Date.now()
  return (
    <section aria-label={t('nodes.terminals.title')} data-terminal-list>
      <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-fw-text-muted">
        {t('nodes.terminals.title')}{terminals && terminals.length > 0 ? ` · ${terminals.length}` : ''}
      </h3>
      {terminals === null ? (
        <div className="py-1 text-sm text-fw-text-muted">{t('common.loading')}</div>
      ) : terminals.length === 0 ? (
        <div className="py-1 text-sm text-fw-text-muted">{t('nodes.terminals.empty')}</div>
      ) : (
        <ul className="-mx-1 max-h-64 space-y-0.5 overflow-y-auto">
          {terminals.map((terminal) => {
            const open = openTerminalIds.has(terminal.id)
            const details = [
              terminal.nodeId,
              terminal.pid > 0 ? `pid ${terminal.pid}` : '',
              terminalShellName(terminal.shell),
              formatAge(terminal.createdAt, now),
            ].filter(Boolean).join(' · ')
            return (
              <li key={terminal.id} data-terminal-row={terminal.id} className="flex items-center gap-0.5 rounded-lg hover:bg-fw-hover">
                <button
                  type="button"
                  onClick={() => onOpen(terminal)}
                  title={`${terminal.cwd} · ${terminal.nodeId}`}
                  className="foxwarm-terminal-list-open flex min-w-0 flex-1 flex-col justify-center rounded-lg px-2 py-1.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {/* Long paths keep their last segments visible. */}
                    <span dir="rtl" className="min-w-0 truncate text-sm text-fw-text-strong">{`\u200E${terminal.cwd}\u200E`}</span>
                    {open && <span className="shrink-0 rounded bg-fw-accent-surface px-1.5 py-px text-[10px] font-medium text-fw-accent dark:bg-fw-accent-surface-strong/40">{t('nodes.terminals.open')}</span>}
                  </span>
                  <span className="truncate text-xs text-fw-text-muted">{details}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onKill(terminal)}
                  data-tooltip
                  aria-label={t('nodes.terminals.kill')}
                  className="foxwarm-terminal-list-kill inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-fw-text-muted hover:bg-fw-selected hover:text-fw-danger focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40"
                >
                  <X className="h-4 w-4" />
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
