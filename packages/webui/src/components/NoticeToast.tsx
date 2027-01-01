import { type HTMLAttributes, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { useI18n } from '../i18n/react'

export const noticeActionClass = 'shrink-0 rounded-full px-2.5 py-0.5 text-sm font-medium text-fw-accent hover:bg-fw-hover disabled:opacity-50 [@media(pointer:coarse)]:min-h-11'

// Notices stack, so none hides another. From `md` up they float below the tab bar and page header.
// A phone has no free room, so the app shell moves down by the stack's height (index.css).
// `over` is for a notice that comes with a conversation and soon goes by itself: on a phone it
// floats below the conversation's header, so the text under it doesn't move twice.
function noticeStack(over: boolean) {
  const phone = over && window.innerWidth < 768
  const existing = document.querySelector<HTMLElement>(phone ? '[data-notice-stack="over"]' : '[data-notice-stack=""]')
  if (existing) return existing
  if (phone) {
    const stack = document.createElement('div')
    stack.dataset.noticeStack = 'over'
    stack.className = 'pointer-events-none fixed inset-x-0 top-[calc(var(--foxwarm-app-top-offset,0px)+var(--foxwarm-safe-area-top,0px)+var(--foxwarm-notice-space,0px)+68px)] z-[60] flex flex-col items-center gap-2'
    return document.body.appendChild(stack)
  }
  const stack = document.createElement('div')
  stack.dataset.noticeStack = ''
  stack.className = 'pointer-events-none fixed inset-x-0 top-[calc(var(--foxwarm-app-top-offset,0px)+var(--foxwarm-safe-area-top,0px)+4px)] z-[60] flex flex-col items-center gap-2 md:top-[calc(var(--foxwarm-app-top-offset,0px)+7.5rem)]'
  new ResizeObserver(() => document.documentElement.style.setProperty('--foxwarm-notice-space', stack.offsetHeight ? `${stack.offsetHeight + 8}px` : '0px')).observe(stack)
  return document.body.appendChild(stack)
}

/** A short non-blocking notice over the page: its text and actions, and a close button. */
export default function NoticeToast({ onClose, over = false, children, ...attributes }: { onClose: () => void; over?: boolean; children: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  const { t } = useI18n()
  return createPortal(
    <div role="status" {...attributes}
      className="pointer-events-auto flex w-fit max-w-[calc(100vw-2rem)] items-center gap-2 rounded-full border border-fw-border bg-fw-surface py-1.5 pl-4 pr-1.5 text-sm text-fw-text shadow-lg">
      {children}
      <button type="button" data-notice-close onClick={onClose} aria-label={t('common.close')} data-tooltip className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-fw-text-muted hover:bg-fw-hover [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11">
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>,
    noticeStack(over),
  )
}
