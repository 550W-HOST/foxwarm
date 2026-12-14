import { memo, useMemo, type ReactNode } from 'react'
import { handleMarkdownLinkClick } from './chatShared'
import ModelThreadCard from './ModelThreadCard'
import type { WebSearchAction } from '../webSearchAction'
import { useI18n } from '../i18n/react'

const WebSearchCard = memo(function WebSearchCard({ action, headerEnd }: { action: WebSearchAction; headerEnd?: ReactNode }) {
  const { t, rich, locale } = useI18n()
  const preview = action.type === 'search' ? action.query : action.type === 'open_page' ? t('timeline.webSearch.openPage', { url: action.url }) : action.error ? t('timeline.webSearch.error') : t('timeline.webSearch.results')
  const body = useMemo(() => {
    if (action.type === 'open_page') {
      return (
        <div className="foxwarm-web-search-body min-w-0 max-w-full break-all text-[13px] leading-5">
          {rich('common.sentences', {
            first: <span className="font-semibold">{t('timeline.webSearch.openPageLabel')}</span>,
            second: <a href={action.url} target="_blank" rel="noopener noreferrer" className="text-fw-accent underline hover:text-fw-accent dark:text-fw-accent dark:hover:text-fw-accent">
              {action.url}
            </a>,
          })}
        </div>
      )
    }

    return (
      <div className="foxwarm-web-search-body min-w-0 max-w-full text-[13px] leading-5">
        {action.type === 'search' && (action.queries.length > 1 ? (
          <ul className="list-disc space-y-1 pl-5">
            {action.queries.map(query => <li key={query} className="break-words">{query}</li>)}
          </ul>
        ) : (
          <div className="break-words">{action.query}</div>
        ))}
        {action.error && <div className="mt-2 text-fw-error">{t('timeline.webSearch.errorDetail', { error: action.error })}</div>}
        {!!action.sources?.length && (
          <div className="mt-2 flex min-w-0 flex-col items-start gap-1 text-xs">
            <span className="font-semibold">{t('timeline.webSearch.sources')}</span>
            {action.sources.map(source => (
              <a key={source.url} data-web-search-source href={source.url} title={source.title} target="_blank" rel="noopener noreferrer" className="max-w-full whitespace-normal [overflow-wrap:anywhere] text-fw-accent underline">
                {source.title}
              </a>
            ))}
          </div>
        )}
      </div>
    )
  }, [action, locale])

  return (
    <ModelThreadCard kind="web-search" label={t('timeline.webSearch.label')} preview={preview} tone="message" defaultExpanded={false} headerEnd={headerEnd}>
      <div onClick={handleMarkdownLinkClick}>{body}</div>
    </ModelThreadCard>
  )
})

export default WebSearchCard
