import { LOCALE_NAMES, type LocalePreference } from '../i18n'
import { useI18n, useLocalePreference } from '../i18n/react'
import { SavedStatus, useSavedStatus } from './SaveBar'
import SegmentedControl from './SegmentedControl'

/** Setup › Appearance: the browser-local WebUI language. It switches live, without a reload. */
export default function LanguageSettings() {
  const { t } = useI18n()
  const [preference, setPreference] = useLocalePreference()
  const status = useSavedStatus()
  // Languages are named in their own language, so a user can find theirs whatever is showing.
  const options: Array<{ value: LocalePreference; label: string; lang?: string }> = [
    { value: 'auto', label: t('language.followBrowser') },
    { value: 'en', label: LOCALE_NAMES.en, lang: 'en' },
    { value: 'zh-CN', label: LOCALE_NAMES['zh-CN'], lang: 'zh-CN' },
  ]
  return (
    <section data-language-settings className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-x-3">
        <h3 id="webui-language-title" className="text-fw-control font-semibold text-fw-text-strong">{t('language.title')}</h3>
        <SavedStatus show={status.saved} />
      </div>
      <SegmentedControl label={t('language.title')} attribute="data-language-option" value={preference} options={options}
        onChange={value => { if (value !== preference) { void setPreference(value); status.markSaved() } }} />
    </section>
  )
}
