import { useMemo, type ReactNode, type Ref } from 'react'
import { useI18n } from '../i18n/react'
import { tooltip } from '../tooltip'

export const LOG_BUTTON_CLASS = 'fw-button fw-button-compact'

/** The time field's first value: today at browser-local midnight. */
export function initialLogTime(): string {
  const today = new Date()
  const month = String(today.getMonth() + 1).padStart(2, '0')
  const day = String(today.getDate()).padStart(2, '0')
  return `${today.getFullYear()}-${month}-${day}T00:00`
}

/** The level of a line that opens with a full timestamp: a server record or a browser entry. */
const LEVEL = /^((?:\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} [+-]\d{4}\]|\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) )(WARN|ERROR)\b/gm

function colorLevels(text: string): ReactNode[] {
  const parts: ReactNode[] = []
  let done = 0
  for (const match of text.matchAll(LEVEL)) {
    const start = match.index + match[1].length
    parts.push(text.slice(done, start), <span key={start} data-log-level={match[2]} className={match[2] === 'ERROR' ? 'text-fw-danger' : 'text-fw-warning'}>{match[2]}</span>)
    done = start + match[2].length
  }
  parts.push(text.slice(done))
  return parts
}

/** The toolbar, notices and text of a log, shared by the server and browser logs. */
export default function LogsFrame({ busy, older, newer, onLatest, time, onTimeChange, onJump, jumpDisabled, lines, notices, viewport, onFollowChange, textAttributes, text }: {
  busy: boolean
  older: { disabled: boolean; run: () => void }
  newer: { disabled: boolean; run: () => void }
  onLatest: () => void
  time: string
  onTimeChange: (value: string) => void
  onJump: () => void
  jumpDisabled: boolean
  lines: number
  notices: ReactNode
  viewport: Ref<HTMLPreElement>
  /** Reports whether the text is scrolled to its end. */
  onFollowChange: (atEnd: boolean) => void
  textAttributes?: Record<`data-${string}`, string | number | undefined>
  text: string
}) {
  const { t } = useI18n()
  const colored = useMemo(() => colorLevels(text), [text])
  return <section data-logs-view aria-busy={busy} className="flex h-full min-h-0 flex-col bg-fw-canvas text-fw-text">
    <div data-logs-toolbar className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-2 border-b border-fw-border bg-fw-surface p-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <button type="button" className={LOG_BUTTON_CLASS} disabled={older.disabled} onClick={older.run}>{t('logs.older')}</button>
        <button type="button" className={LOG_BUTTON_CLASS} disabled={newer.disabled} onClick={newer.run}>{t('logs.newer')}</button>
        <button type="button" className={LOG_BUTTON_CLASS} onClick={onLatest}>{t('logs.latest')}</button>
        <form className="flex min-w-0 flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); onJump() }}>
          <input type="datetime-local" step="1" aria-label={t('logs.time')} value={time} onChange={event => onTimeChange(event.target.value)} className="h-fw-control-compact min-w-0 rounded-fw-control border border-fw-border bg-fw-surface px-2 text-xs text-fw-text" />
          <button type="submit" className={LOG_BUTTON_CLASS} disabled={jumpDisabled} {...tooltip({ detail: t('logs.jumpHint') })}>{t('logs.jump')}</button>
        </form>
      </div>
      <div className="flex items-center gap-2">
        <span data-logs-line-count className="whitespace-nowrap text-right text-xs text-fw-text-muted">{t('logs.lineCount', { count: lines })}</span>
      </div>
    </div>
    {notices}
    <pre ref={viewport} {...textAttributes} data-logs-text onScroll={event => {
      const element = event.currentTarget
      onFollowChange(element.scrollHeight - element.scrollTop - element.clientHeight < 4)
    }} className="m-0 min-h-0 flex-1 overflow-auto whitespace-pre p-3 font-mono text-xs leading-5 max-md:whitespace-pre-wrap max-md:[overflow-wrap:anywhere]" tabIndex={0}>{colored}</pre>
  </section>
}
