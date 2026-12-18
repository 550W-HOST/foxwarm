import { LOCALE_NAMES, type LocalePreference } from '../i18n'
import { useI18n, useLocalePreference } from '../i18n/react'

/** Setup › Appearance: the browser-local WebUI language. It switches live, without a reload. */
export default function LanguageSettings() {
  const { t } = useI18n()
  const [preference, setPreference] = useLocalePreference()
  // Languages are named in their own language, so a user can find theirs whatever is showing.
  const options: Array<{ value: LocalePreference; label: string; lang?: string }> = [
    { value: 'auto', label: t('language.followBrowser') },
    { value: 'en', label: LOCALE_NAMES.en, lang: 'en' },
    { value: 'zh-CN', label: LOCALE_NAMES['zh-CN'], lang: 'zh-CN' },
  ]
  return (
    <section data-language-settings className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <h3 id="webui-language-title" className="text-sm font-medium text-fw-text-strong">{t('language.title')}</h3>
      <div role="group" aria-labelledby="webui-language-title" className="appearance-control inline-flex flex-wrap gap-1 rounded-lg border border-fw-border bg-fw-surface p-1">
        {options.map(option => (
          <button
            key={option.value}
            type="button"
            lang={option.lang}
            data-language-option={option.value}
            aria-pressed={preference === option.value}
            onClick={() => { void setPreference(option.value) }}
            className={`rounded-md px-3 py-1.5 text-xs ${preference === option.value ? 'bg-fw-selected text-fw-accent' : 'text-fw-text-muted hover:bg-fw-hover'}`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </section>
  )
}
