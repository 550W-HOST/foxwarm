import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Download, Trash2 } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { ManagementSectionActions } from '../management/sectionActions'
import { browserLog, downloadBrowserLog, formatLogLine, readBrowserLog, type BrowserLogLine } from '../browserLog/client'
import { useConfirm } from './ConfirmDialog'
import LogsFrame, { initialLogTime } from './LogsFrame'

const DISPLAY_CHARS = 200 * 1024

/** The newest lines that fit, ending before `end`. */
function startFor(lines: string[], end: number): number {
  let start = end
  let size = 0
  while (start > 0 && size + lines[start - 1].length <= DISPLAY_CHARS) size += lines[--start].length + 1
  return Math.min(start, Math.max(0, end - 1))
}

/** As many lines as fit, starting at `start`. */
function endFor(lines: string[], start: number): number {
  let end = start
  let size = 0
  while (end < lines.length && size + lines[end].length <= DISPLAY_CHARS) size += lines[end++].length + 1
  return Math.max(end, Math.min(lines.length, start + 1))
}

type Shown = { entries: BrowserLogLine[]; lines: string[]; start: number; end: number }
const EMPTY: Shown = { entries: [], lines: [], start: 0, end: 0 }

const latestOf = (entries: BrowserLogLine[]): Shown => {
  const lines = entries.map(formatLogLine)
  return { entries, lines, start: startFor(lines, lines.length), end: lines.length }
}

export default function BrowserLogsView() {
  const { t } = useI18n()
  const [shown, setShown] = useState<Shown>(EMPTY)
  const [live, setLive] = useState(true)
  const [epoch, setEpoch] = useState(0)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [time, setTime] = useState(initialLogTime)
  const viewport = useRef<HTMLPreElement>(null)
  const follow = useRef(true)
  const { confirm, dialog } = useConfirm()

  useEffect(() => {
    if (!live) return
    let active = true
    let timer: number | null = null
    let reading = false
    let again = false
    const load = async () => {
      timer = null
      if (reading) { again = true; return }
      reading = true
      const entries = await readBrowserLog()
      reading = false
      if (!active) return
      setShown(latestOf(entries))
      setBusy(false)
      if (again) { again = false; later() }
    }
    // New entries redraw at most once a second.
    const later = () => { if (active && timer === null) timer = window.setTimeout(() => void load(), 1000) }
    const unsubscribe = browserLog()?.subscribe(later)
    void load()
    return () => { active = false; unsubscribe?.(); if (timer !== null) window.clearTimeout(timer) }
  }, [live, epoch])

  // Cleared or signed out, here or in another page: what is on screen goes, live or not.
  useEffect(() => browserLog()?.subscribe(cleared => {
    if (!cleared) return
    setShown(EMPTY)
    setLive(true)
    setEpoch(value => value + 1)
  }), [])

  useLayoutEffect(() => {
    if (live && follow.current && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight
  }, [shown, live])

  const show = (start: number, end: number) => {
    setLive(false)
    setShown(current => ({ ...current, start, end }))
    if (viewport.current) viewport.current.scrollTop = 0
  }
  const latest = () => {
    follow.current = true
    setLive(true)
    setEpoch(value => value + 1)
  }
  const jump = () => {
    const parsed = new Date(time).getTime()
    if (!time || !Number.isFinite(parsed)) { setError(t('logs.error.invalidTime')); return }
    setError('')
    const found = shown.entries.findIndex(entry => entry.t >= parsed)
    const start = found < 0 ? startFor(shown.lines, shown.lines.length) : found
    show(start, endFor(shown.lines, start))
  }
  const clear = async () => {
    if (!await confirm({ title: t('logs.clear.title'), body: t('logs.clear.message'), confirmLabel: t('logs.clear') })) return
    await browserLog()?.clear()
    latest()
  }
  const download = () => {
    setError('')
    downloadBrowserLog().catch(() => setError(t('logs.error.download')))
  }

  return <>
    <ManagementSectionActions>
      <button type="button" data-browser-log-clear className="fw-button fw-button-ghost fw-button-compact fw-button-icon" aria-label={t('logs.clear')} title={t('logs.clear')} disabled={!shown.entries.length} onClick={() => void clear()}>
        <Trash2 className="h-4 w-4" aria-hidden="true" />
      </button>
      <button type="button" data-browser-log-download className="fw-button fw-button-primary fw-button-compact" aria-label={t('logs.download')} title={t('logs.download')} onClick={download}>
        <Download className="h-3.5 w-3.5" aria-hidden="true" /><span className="max-md:hidden">{t('logs.download')}</span>
      </button>
    </ManagementSectionActions>
    <LogsFrame
      busy={busy}
      older={{ disabled: busy || shown.start <= 0, run: () => show(startFor(shown.lines, shown.start), shown.start) }}
      newer={{ disabled: busy || live || shown.end >= shown.lines.length, run: () => show(shown.end, endFor(shown.lines, shown.end)) }}
      onLatest={latest}
      time={time} onTimeChange={setTime} onJump={jump} jumpDisabled={busy || !shown.entries.length || !time}
      lines={shown.end - shown.start}
      notices={<>
        {error && <div role="alert" className="shrink-0 border-b border-fw-border bg-fw-danger-surface px-3 py-2 text-sm text-fw-danger">{error}</div>}
        {!busy && !shown.entries.length && <div className="p-4 text-sm text-fw-text-muted">{t('logs.browserEmpty')}</div>}
      </>}
      viewport={viewport} onFollowChange={atEnd => { follow.current = atEnd }}
      text={shown.lines.slice(shown.start, shown.end).join('\n')}
    />
    {dialog}
  </>
}
