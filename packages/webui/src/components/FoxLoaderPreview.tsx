import { useEffect, useRef, useState, type ReactNode } from 'react'
import { RotateCcw, Expand } from 'lucide-react'
import { FoxCub, FoxSplashScreen, FoxSpinner, FoxThinking, FoxSleeping } from './FoxLoaders'
import FoxThinkingText from './FoxThinkingText'
import { useI18n } from '../i18n/react'

function PreviewCard({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col rounded-xl border border-fw-border bg-fw-surface dark:border-fw-border-muted">
      <div className="flex h-9 items-center gap-2 border-b border-fw-border px-3 dark:border-fw-border-muted">
        <h4 className="min-w-0 flex-1 truncate text-xs font-medium text-fw-text-muted">{title}</h4>
        {action}
      </div>
      <div className="flex min-h-[140px] flex-1 items-center justify-center p-4">{children}</div>
    </div>
  )
}

const iconButtonClass = 'inline-flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong'

/** Live previews of the fox loaders, rendered with the active theme's accent. */
export default function FoxLoaderPreview() {
  const { t } = useI18n()
  const [replay, setReplay] = useState(0)
  const [splash, setSplash] = useState(false)
  const splashButtonRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!splash) return
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setSplash(false)
    }
    document.addEventListener('keydown', keydown, true)
    return () => {
      document.removeEventListener('keydown', keydown, true)
      splashButtonRef.current?.focus({ preventScroll: true })
    }
  }, [splash])

  return (
    <section data-fox-loader-preview className="mt-6 border-t border-fw-border pt-5 dark:border-fw-border-muted">
      <h3 className="text-sm font-medium text-fw-text-strong">{t('appearance.loaders')}</h3>

      <div className="mt-4 grid grid-cols-[repeat(auto-fit,minmax(min(100%,232px),1fr))] gap-4">
        <PreviewCard
          title={t('appearance.splash')}
          action={<>
            <button type="button" onClick={() => setReplay(count => count + 1)} className={iconButtonClass} aria-label={t('appearance.replaySplash')}><RotateCcw className="h-3 w-3" aria-hidden="true" />{t('appearance.replay')}</button>
            <button ref={splashButtonRef} type="button" onClick={() => setSplash(true)} className={iconButtonClass} aria-label={t('appearance.previewSplash')}><Expand className="h-3 w-3" aria-hidden="true" />{t('appearance.fullScreen')}</button>
          </>}
        >
          <FoxCub key={replay} size={120} />
        </PreviewCard>
        <PreviewCard title={t('appearance.runtimeStatus')}>
          <div className="flex min-w-0 flex-col gap-3"><div className="inline-flex min-w-0 max-w-full items-center gap-2.5 text-base text-fw-accent">
            <FoxThinking className="shrink-0" size={24} />
            <FoxThinkingText />
          </div><div className="inline-flex items-center gap-2.5 text-base text-fw-warning"><FoxSleeping /><span>{t('appearance.waiting')}</span></div></div>
        </PreviewCard>
        <PreviewCard title={t('appearance.spinner')}>
          <div className="flex items-end gap-5">
            <FoxSpinner size={20} />
            <FoxSpinner size={28} />
            <FoxSpinner size={40} />
          </div>
        </PreviewCard>
      </div>
      {splash && <FoxSplashScreen onClick={() => setSplash(false)} />}
    </section>
  )
}
