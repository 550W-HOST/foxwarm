import type { MouseEvent } from 'react'
import { t, type PlainMessageKey } from '../i18n'
import { openNodePreview, openPendingPreviewWindow, previewErrorKey } from '../nodePreviews'
import { parseLocalPage } from '../localPages'
import type { WebUiNodeTarget } from '../nodeTargets'
import type { FileLinkRenderer } from './markdownRenderer'

/**
 * Links to a page on `node`'s own address (`http://localhost:5173/pricing`), which the reader's
 * computer can't reach, open that Node's preview. The link keeps its address for copying and for
 * new-tab gestures; other links go to `next`.
 */
export function pageLinkRenderer(node: WebUiNodeTarget | null, next: FileLinkRenderer | undefined): FileLinkRenderer {
  return href => {
    const page = node && parseLocalPage(href)
    if (!page) return next?.(href)
    return {
      href,
      attributes: {
        'data-page-node': node.id,
        'data-tooltip': t('previews.openLink', { node: node.displayName, port: page.port }),
      },
    }
  }
}

/** Delegated handler for rendered Markdown: true when a plain click was on a page link. */
export function handlePageLinkClick(event: MouseEvent<HTMLElement>, onError: (error: PlainMessageKey | null) => void): boolean {
  const anchor = (event.target as Element).closest<HTMLAnchorElement>('a[data-page-node]')
  const node = anchor?.dataset.pageNode
  const page = parseLocalPage(anchor?.getAttribute('href') ?? '')
  if (!node || !page || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false
  event.preventDefault()
  event.stopPropagation()
  onError(null)
  const target = openPendingPreviewWindow()
  if (!target) onError('previews.blocked')
  else openNodePreview(target, node, page.port, undefined, page).catch(error => onError(previewErrorKey(error, 'previews.openFailed')))
  return true
}
