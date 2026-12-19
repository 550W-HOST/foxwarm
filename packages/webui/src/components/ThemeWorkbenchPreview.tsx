import type { CSSProperties } from 'react'
import { ArrowUp, Bot, Check, ChevronDown, Code2, FileText, GitBranch, MessageSquare, Plus, Search, Settings, SquareTerminal } from 'lucide-react'
import { themeVariantCssVariables, type ThemeVariant } from '../theme/manifest'
import { FoxwarmMark } from './FoxwarmMark'
import { useI18n } from '../i18n/react'
import './ThemeWorkbenchPreview.css'

/** A static, locally scoped sample: no Session data, runtime mutation, or live controls. */
export default function ThemeWorkbenchPreview({ variant }: { variant: ThemeVariant }) {
  const { t } = useI18n()
  const review = t('appearance.sample.review')
  return <div className="theme-scene" data-theme-workbench-preview data-card={variant.composition.card} data-header={variant.composition.header} data-density={variant.composition.density} data-treatment={variant.componentTreatment} style={themeVariantCssVariables(variant) as CSSProperties} role="img" aria-label={t('appearance.sample.label')}>
    <aside className="theme-scene-sidebar">
      <div className="theme-scene-brand"><FoxwarmMark className="theme-scene-brand-mark" /><strong>Foxwarm</strong><span className="theme-scene-brand-settings"><Settings /></span></div>
      <div className="theme-scene-launchers">
        <div><Bot /><span>{t('appearance.sample.agents')}</span><Plus /></div>
        <div><Code2 /><span>{t('appearance.sample.code')}</span><ChevronDown /></div>
        <div><SquareTerminal /><span>{t('appearance.sample.terminal')}</span><ChevronDown /></div>
      </div>
      <div className="theme-scene-search"><Search /><span>{t('appearance.sample.search')}</span></div>
      <div className="theme-scene-section-label">{t('appearance.sample.sessions')}</div>
      <div className="theme-scene-session theme-scene-session-selected"><MessageSquare /><span>{review}</span></div>
      <div className="theme-scene-session"><MessageSquare /><span>{t('appearance.sample.implementation')}</span></div>
      <div className="theme-scene-session theme-scene-session-child"><GitBranch /><span>{t('appearance.sample.designNotes')}</span></div>
      <div className="theme-scene-sidebar-footer"><FileText /><span>{t('appearance.sample.tasks')}</span><Settings /></div>
    </aside>
    <main className="theme-scene-main">
      <div className="theme-scene-tabs"><span className="theme-scene-tab-active"><MessageSquare />{review}<span>×</span></span><span><FileText />{t('appearance.sample.notes')}</span><Plus /></div>
      <header className="theme-scene-heading"><MessageSquare /><div><strong>{review}</strong><span>{t('appearance.sample.localSession')}</span></div><Search /><Code2 /></header>
      <div className="theme-scene-conversation">
        <div className="theme-scene-user">{t('appearance.sample.userMessage')}</div>
        <section className="theme-scene-assistant"><div className="theme-scene-card-header"><Bot /><span>Foxwarm</span><span>1.2s</span></div><div className="theme-scene-card-body"><p>{t('appearance.sample.reply')}</p><pre><span className="theme-scene-keyword">const</span> theme = {'{'}<br />{'  '}accent: <span className="theme-scene-string">'auto'</span>,<br />{'  '}spacing: <span className="theme-scene-number">12</span><br />{'}'}</pre></div></section>
        <section className="theme-scene-tool"><div className="theme-scene-tool-header"><SquareTerminal /><strong>exec</strong><span>0.8s</span><Check /></div><div className="theme-scene-tool-body"><code>npm run check</code><span>{t('appearance.sample.checksPassed')}</span></div></section>
      </div>
      <div className="theme-scene-composer"><span>{t('appearance.sample.composer')}</span><div><Plus /><span>{t('appearance.sample.model')}</span><ChevronDown /><span className="theme-scene-send"><ArrowUp /></span></div></div>
      <footer className="theme-scene-status"><SquareTerminal /><span>{t('appearance.sample.terminal')}</span><span className="theme-scene-status-spacer" /><GitBranch /><span>{t('appearance.sample.ready')}</span></footer>
    </main>
  </div>
}
