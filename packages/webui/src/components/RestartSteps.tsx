import { useI18n } from '../i18n/react'
import type { PlainMessageKey } from '../i18n'
import CopyLine from './CopyLine'

/** How this installation is restarted, as Main detected it (`InstallationRestart`). */
export type RestartGuide = { kind: string; command?: string | null }

const STEPS: Record<string, PlainMessageKey> = {
  terminal: 'management.restart.terminal',
  powershell: 'management.restart.powershell',
  foreground: 'management.restart.foreground',
  container: 'management.restart.container',
  'desktop-windows': 'management.restart.desktopWindows',
  'desktop-macos': 'management.restart.desktopMacos',
}

/** A section of the installation guide, by an anchor both languages have. */
export const installingDocs = (locale: string, anchor: 'restart' | 'reverse-proxy') =>
  `https://foxwarm.net/${locale === 'zh-CN' ? 'zh/' : ''}docs/installing/#${anchor}`

/** How to restart Foxwarm on this installation: the one explanation every setting that needs a restart shows. */
export default function RestartSteps({ guide }: { guide: RestartGuide | null | undefined }) {
  const { t, rich, locale } = useI18n()
  const step = guide ? STEPS[guide.kind] : undefined
  return <div data-restart-steps={guide?.kind ?? 'unknown'} className="space-y-2 text-fw-control text-fw-text">
    <p>{step ? t(step) : rich('management.restart.unknown', {
      link: <a href={installingDocs(locale, 'restart')} target="_blank" rel="noopener noreferrer" className="font-medium text-fw-accent underline">{t('management.restart.docs')}</a>,
    })}</p>
    {step && guide?.command ? <CopyLine value={guide.command} label={t('management.restart.command')} copyLabel={t('management.restart.copy')} data-restart-command /> : null}
    <p className="text-fw-small text-fw-text-muted">{t('management.restart.after')}</p>
  </div>
}
