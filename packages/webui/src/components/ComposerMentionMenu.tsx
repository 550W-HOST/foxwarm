import { Fragment, useEffect, useRef } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { usePrimaryPointerCoarse } from '../pointerQueries'
import ComposerMenu from './ComposerMenu'
import { ReferenceIconView } from './MessageReferenceChip'
import type { useComposerMentions, MentionGroup } from './useComposerMentions'

const GROUPS = {
  sessions: 'composer.mention.sessions', nodes: 'composer.mention.nodes', models: 'composer.mention.models', files: 'composer.mention.files',
} as const satisfies Record<MentionGroup, string>

export const MENTION_LIST_ID = 'composer-mention-list'
export const mentionRowId = (index: number) => `${MENTION_LIST_ID}-${index}`

/** The @ menu. The editor keeps the focus, so presses act on mousedown and take none of it. */
export default function ComposerMentionMenu({ menu }: { menu: ReturnType<typeof useComposerMentions> }) {
  const { t } = useI18n()
  const coarse = usePrimaryPointerCoarse()
  const listRef = useRef<HTMLDivElement>(null)
  const { rows, index, note, location, back, retry } = menu
  const activeKey = rows[index]?.key
  // A folder's own rows need no heading unless Sessions stand beside them.
  const headed = location === null || rows.some(row => row.group === 'sessions')
  // At the first row the group's heading shows too.
  useEffect(() => {
    if (index === 0) listRef.current?.scrollTo({ top: 0 })
    else listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [activeKey, index])
  return (
    <ComposerMenu data-composer-mentions={location === null ? 'search' : 'folder'}
      title={location === null ? <span>{t('composer.mention.title')}</span> : <span className="flex min-w-0 flex-1 items-center gap-1">
        <button type="button" tabIndex={-1} data-mention-back aria-label={t('composer.mention.back')} onMouseDown={event => { event.preventDefault(); back?.() }}
          className="foxwarm-touch-target foxwarm-touch-target-28 -my-1 -ml-1.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-fw-sm hover:bg-fw-hover hover:text-fw-text-strong">
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span className="truncate font-mono" title={location}>{location}</span>
      </span>}
      keys={!coarse && <span className="shrink-0 text-fw-caption">{t(rows.length ? 'composer.commands.keys' : 'composer.mention.dismissKey')}</span>}>
      <div ref={listRef} id={MENTION_LIST_ID} role="listbox" aria-label={t('composer.mention.title')} className="fw-menu-list min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {rows.map((row, at) => <Fragment key={row.key}>
          {headed && row.group !== rows[at - 1]?.group && <div role="presentation" className="fw-menu-header">{t(GROUPS[row.group])}</div>}
          <div id={mentionRowId(at)} role="option" aria-selected={at === index} data-active={at === index} data-mention-row={row.key} className="fw-menu-item"
            onMouseMove={() => { if (at !== index) menu.highlight(row) }}
            onMouseDown={event => { event.preventDefault(); if (event.button === 0) menu.choose(row) }}>
            <ReferenceIconView icon={row.icon} size={16} className="shrink-0 text-fw-text-muted" />
            <span className="min-w-0 max-w-full shrink truncate">{row.label}</span>
            {row.detail && <span className="min-w-0 flex-1 truncate font-mono text-fw-small text-fw-text-muted" title={row.detail}>{row.detail}</span>}
            {row.status && <span className="shrink-0 text-fw-small text-fw-text-muted">{row.status}</span>}
            {row.opens && <ChevronRight size={14} aria-hidden="true" className="ml-auto shrink-0 text-fw-text-muted" />}
          </div>
        </Fragment>)}
        {note && <div role="status" data-mention-note className="fw-menu-note flex items-center justify-between gap-3">
          <span className="min-w-0 [overflow-wrap:anywhere]">{note}</span>
          {retry && <button type="button" tabIndex={-1} className="fw-button fw-button-secondary fw-button-compact shrink-0" onMouseDown={event => { event.preventDefault(); retry() }}>{t('common.retry')}</button>}
        </div>}
      </div>
    </ComposerMenu>
  )
}
