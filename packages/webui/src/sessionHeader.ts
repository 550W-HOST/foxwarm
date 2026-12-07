import { t } from './i18n/core'

export function formatSessionHeaderSubtitle(sessionId: string, cwd?: string | null): string {
  const sessionLabel = t('chat.header.sessionSubtitle', { sessionId })
  return typeof cwd === 'string' && cwd.trim() ? `${sessionLabel} · ${cwd}` : sessionLabel
}