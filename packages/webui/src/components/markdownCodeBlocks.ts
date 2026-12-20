// Code blocks of rendered Markdown replies: a bar with the block's language and a Copy button,
// and syntax highlighting once a finished block scrolls into view. The sanitized HTML stays the
// cached render output; this decorates the mounted DOM, so a re-render (streaming, a new text)
// starts again from plain blocks.
import { loadCodeHighlighter } from '../codeEditor/loader'
import { t } from '../i18n/core'
import { copyTextToClipboard } from './chatShared'

/** Larger blocks stay plain: highlighting them would hold up the page for little benefit. */
const HIGHLIGHT_MAX_CHARS = 20_000
const COPIED_MS = 1500

const blockLanguage = (code: HTMLElement) => /(?:^|\s)language-([^\s]+)/.exec(code.className)?.[1] || ''

/**
 * Adds the bar to each plain code block under `root`; with `highlight`, colors them as they come
 * into view. Returns the cleanup.
 */
export function decorateCodeBlocks(root: HTMLElement, highlight: boolean): () => void {
  const observer = highlight && typeof IntersectionObserver !== 'undefined'
    ? new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        observer!.unobserve(entry.target)
        void highlightBlock(entry.target as HTMLElement)
      }
    }, { rootMargin: '400px 0px' })
    : null
  for (const pre of root.querySelectorAll<HTMLPreElement>('.foxwarm-markdown-segment pre')) {
    const code = pre.querySelector<HTMLElement>(':scope > code')
    if (!code) continue
    const language = blockLanguage(code)
    const watch = () => { if (observer && language && !code.dataset.highlighted && (code.textContent?.length ?? 0) <= HIGHLIGHT_MAX_CHARS) observer.observe(code) }
    // Decorated while it streamed: only the highlighting is left to do.
    if (pre.parentElement?.classList.contains('foxwarm-code-block')) { watch(); continue }
    const block = document.createElement('div')
    block.className = 'foxwarm-code-block'
    block.dataset.codeBlock = language
    const bar = document.createElement('div')
    bar.className = 'foxwarm-code-block-bar'
    bar.dataset.searchExclude = 'true'
    const label = document.createElement('span')
    label.className = 'foxwarm-code-block-language'
    label.textContent = language
    const copy = document.createElement('button')
    copy.type = 'button'
    copy.className = 'foxwarm-code-block-copy'
    copy.dataset.markdownCodeCopy = ''
    copy.setAttribute('aria-label', t('timeline.codeBlock.copy'))
    copy.textContent = t('common.copy')
    bar.append(label, copy)
    pre.replaceWith(block)
    block.append(bar, pre)
    watch()
  }
  return () => observer?.disconnect()
}

async function highlightBlock(code: HTMLElement) {
  const source = code.textContent ?? ''
  try {
    const fragment = await (await loadCodeHighlighter()).highlightToFragment(source, blockLanguage(code))
    // The block may have been replaced or changed meanwhile.
    if (!fragment || !code.isConnected || code.textContent !== source) return
    code.replaceChildren(fragment)
    code.dataset.highlighted = 'true'
  } catch {
    // Highlighting is decoration; the plain block stays.
  }
}

/** Handles a press on a code block's Copy button; true when it was one. */
export function handleCodeCopyClick(event: React.MouseEvent<HTMLElement>): boolean {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-markdown-code-copy]')
  if (!button || !event.currentTarget.contains(button)) return false
  const code = button.closest('.foxwarm-code-block')?.querySelector('pre > code')
  if (!code) return true
  void copyTextToClipboard((code.textContent ?? '').replace(/\n$/, '')).then(() => {
    button.textContent = t('common.copied')
    button.dataset.copied = 'true'
    window.setTimeout(() => {
      button.textContent = t('common.copy')
      delete button.dataset.copied
    }, COPIED_MS)
  }, () => {})
  return true
}
