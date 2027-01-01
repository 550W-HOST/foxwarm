import RunningCommands from './RunningCommands'
import { useI18n } from '../i18n/react'

/** A small text button whose touch area reaches past the 24px line it stands in. */
export const activityButtonClass = 'fw-activity-button relative min-w-0 max-w-full rounded-fw-sm hover:text-fw-text-strong focus-visible:underline'

/**
 * The line under the status text: background commands and child Sessions that are running now.
 * The last part names what runs, so one part alone reads "2 child sessions running". On a narrow
 * screen the end is cut, never wrapped.
 */
export default function BackgroundActivity({ sessionId, commands, children, onShowChildren }: {
  sessionId: string
  commands: number
  children: number
  /** Shows them in the Session panel; without one, the number is plain text. */
  onShowChildren?: () => void
}) {
  const { t } = useI18n()
  const running = t('status.children.count', { count: children })
  return <>
    {commands > 0 && <RunningCommands sessionId={sessionId} count={commands} label={t(children > 0 ? 'status.commands.short' : 'status.commands.count', { count: commands })} />}
    {commands > 0 && children > 0 && <span aria-hidden="true" className="shrink-0 whitespace-pre"> · </span>}
    {children > 0 && (onShowChildren
      ? <button type="button" data-running-children={children} onClick={onShowChildren} className={activityButtonClass}><span className="block truncate">{running}</span></button>
      : <span data-running-children={children} className="min-w-0 truncate">{running}</span>)}
  </>
}
