import { useState } from 'react'
import { LayoutPanelLeft, MessageCircle } from 'lucide-react'
import { FoxwarmMark } from './FoxwarmMark'
import { saveWebUiMode, type WebUiModeName } from '../webUiMode'
import { useI18n } from '../i18n/react'

/**
 * The first-run question of a new installation, after its first Setup step: simple (preselected)
 * or full. It covers the page until a choice is saved; either can be changed later from the menu.
 */
export default function ModeChoiceScreen() {
  const { t } = useI18n()
  const [choice, setChoice] = useState<WebUiModeName>('simple')
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const options = [
    { mode: 'simple' as const, Icon: MessageCircle, title: t('simple.choice.simple.title'), description: t('simple.choice.simple.description'), recommended: true },
    { mode: 'full' as const, Icon: LayoutPanelLeft, title: t('simple.choice.full.title'), description: t('simple.choice.full.description'), recommended: false },
  ]
  const submit = async () => {
    setSaving(true)
    setFailed(false)
    try { await saveWebUiMode(choice) } catch { setFailed(true) } finally { setSaving(false) }
  }
  return (
    <div data-mode-choice className="foxwarm-fixed-viewport-shell fixed inset-0 z-[60] flex flex-col overflow-y-auto bg-fw-canvas">
      <div className="shrink-0" data-frame-row="inline" data-frame-drag style={{ minHeight: 'var(--foxwarm-frame-pad-top, 0px)' }} />
      <div className="m-auto flex w-full max-w-xl flex-col px-5 py-10">
        <FoxwarmMark className="mb-4 h-10 w-10" />
        <h1 className="text-xl font-semibold text-fw-text-strong">{t('simple.choice.title')}</h1>
        <div role="radiogroup" aria-label={t('simple.choice.title')} className="mt-5 flex flex-col gap-3">
          {options.map(({ mode, Icon, title, description, recommended }) => (
            <button key={mode} type="button" role="radio" aria-checked={choice === mode} data-mode-option={mode} onClick={() => setChoice(mode)}
              className={`flex min-w-0 items-start gap-3 rounded-xl border px-4 py-3.5 text-left transition ${choice === mode ? 'border-fw-accent-border bg-fw-accent-surface/50 ring-1 ring-fw-accent-border dark:bg-fw-accent-surface-strong/15' : 'border-fw-border bg-fw-surface hover:bg-fw-hover'}`}>
              <Icon className={`mt-0.5 h-5 w-5 shrink-0 ${choice === mode ? 'text-fw-accent' : 'text-fw-text-muted'}`} aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-fw-text-strong">{title}</span>
                  {recommended && <span className="rounded bg-fw-accent-surface px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-fw-accent dark:bg-fw-accent-surface-strong/40">{t('questions.recommended')}</span>}
                </span>
                <span className="mt-1 block text-sm text-fw-text-muted">{description}</span>
              </span>
              <span aria-hidden="true" className={`mt-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${choice === mode ? 'border-fw-accent bg-fw-accent' : 'border-fw-border-strong'}`}>
                {choice === mode && <span className="h-1.5 w-1.5 rounded-full bg-fw-accent-text" />}
              </span>
            </button>
          ))}
        </div>
        <p className="mt-4 text-sm text-fw-text-muted">{t('simple.choice.later')}</p>
        {failed && <div role="alert" className="mt-3 text-sm text-fw-danger">{t('simple.choice.failed')}</div>}
        <button type="button" data-mode-choice-continue disabled={saving} onClick={() => void submit()}
          className="mt-6 self-start rounded-lg bg-fw-accent px-5 py-2 text-sm font-medium text-fw-accent-text hover:opacity-90 disabled:opacity-50">
          {saving ? t('common.loading') : t('simple.choice.continue')}
        </button>
      </div>
    </div>
  )
}
