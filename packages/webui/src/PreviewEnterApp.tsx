// `<base>preview-enter?host=<preview host>&path=<path>`: a preview host sends a visitor without its
// cookie here. Signed in, the page exchanges the request for a single-use grant and continues to
// the preview. It navigates only to the grant consumer of the requested preview's own origin.
import { useCallback, useEffect, useState } from 'react'
import { FoxSpinner } from './components/FoxLoaders'
import { grantPreviewEnter, parsePreviewEnterQuery, previewErrorKey, PreviewRequestError } from './nodePreviews'
import { useI18n } from './i18n/react'
import type { PlainMessageKey } from './i18n'

type State = { kind: 'opening' } | { kind: 'error'; message: PlainMessageKey; retry: boolean }

const INVALID_LINK = 'previews.invalidLink'
const replaceLocation = (url: string) => window.location.replace(url)

export default function PreviewEnterApp({ role, navigate = replaceLocation }: {
  role: 'admin' | 'webui' | 'guest' | 'member'
  /** Replaced by tests. */
  navigate?: (url: string) => void
}) {
  const { t, locale } = useI18n()
  const [state, setState] = useState<State>({ kind: 'opening' })
  const enter = useCallback(async (signal: AbortSignal) => {
    if (role !== 'admin') { setState({ kind: 'error', message: 'previews.forbidden', retry: false }); return }
    const target = parsePreviewEnterQuery(window.location.search)
    if (!target) { setState({ kind: 'error', message: INVALID_LINK, retry: false }); return }
    setState({ kind: 'opening' })
    try {
      const url = await grantPreviewEnter(target, signal)
      if (signal.aborted) return
      if (!url) { setState({ kind: 'error', message: INVALID_LINK, retry: false }); return }
      navigate(url)
    } catch (error) {
      if (signal.aborted) return
      const known = error instanceof PreviewRequestError
      setState(known && error.status === 404
        ? { kind: 'error', message: 'previews.deleted', retry: false }
        : known && error.status === 400
          ? { kind: 'error', message: INVALID_LINK, retry: false }
          : { kind: 'error', message: previewErrorKey(error, 'previews.openFailed'), retry: !known || error.status !== 403 })
    }
  }, [navigate, role])

  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void enter(controller.signal)
    return () => controller.abort()
  }, [enter, attempt])

  useEffect(() => { document.title = state.kind === 'opening' ? t('previews.opening') : t('previews.title') }, [state.kind, locale, t])

  return (
    <main className="foxwarm-fixed-viewport-shell flex h-full items-center justify-center bg-fw-canvas p-6 text-fw-text" data-preview-enter={state.kind}>
      {state.kind === 'opening' ? (
        <p role="status" className="inline-flex items-center gap-2 text-sm text-fw-text-muted"><FoxSpinner size={20} />{t('previews.opening')}</p>
      ) : (
        <div className="max-w-sm text-center">
          <p role="alert" className="text-sm text-fw-text-strong">{t(state.message)}</p>
          <div className="mt-4 flex justify-center gap-2">
            {state.retry ? <button type="button" onClick={() => setAttempt(value => value + 1)}
              className="rounded-lg border border-fw-border px-3 py-1.5 text-sm hover:bg-fw-hover">{t('previews.tryAgain')}</button> : null}
            <a href="./" className="rounded-lg px-3 py-1.5 text-sm text-fw-accent hover:underline">{t('previews.goHome')}</a>
          </div>
        </div>
      )}
    </main>
  )
}
