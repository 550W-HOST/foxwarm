import '../index.css'
import { createRoot } from 'react-dom/client'
import { initializeLocale, setLocalePreference } from '../i18n'
import { initializeThemeRuntime, setThemeSelection } from '../theme'
import { installTooltips } from '../tooltip'
import ComponentGallery from './ComponentGallery'

// The component gallery: every shared control in its states, in the active theme. Query
// parameters pick the theme (`theme`), color mode (`mode`), language (`locale`) and the
// sections shown (`section`, comma-separated), so screenshot tests can open one view directly.
const params = new URLSearchParams(location.search)
initializeThemeRuntime()
installTooltips()
const theme = params.get('theme')
const mode = params.get('mode')
if (theme || mode === 'light' || mode === 'dark') {
  setThemeSelection({
    ...(mode === 'light' || mode === 'dark' ? { colorMode: mode } : {}),
    ...(theme ? { lightThemeId: theme, darkThemeId: theme } : {}),
  })
}
const locale = params.get('locale')
const ready = locale === 'en' || locale === 'zh-CN' ? setLocalePreference(locale) : initializeLocale()
void ready.then(() => createRoot(document.getElementById('root')!).render(<ComponentGallery sections={params.get('section')?.split(',').filter(Boolean)} />))
