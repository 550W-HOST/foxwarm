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
    <section data-language-settings className="mt-6 border-t border-fw-border pt-5 dark:border-fw-border-muted">
      <h2 id="webui-language-title" className="text-base font-semibold text-fw-text-strong">{t('language.title')}</h2>
      <div role="group" aria-labelledby="webui-language-title" className="mt-3 inline-flex flex-wrap gap-1 rounded-lg border border-fw-border bg-fw-surface p-1">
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
