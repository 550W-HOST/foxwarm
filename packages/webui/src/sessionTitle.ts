import { t } from './i18n/core'

/** Main's generated name for a Session created without one: a real `MMdd` date, `_`, and up to five base-36 characters. */
const GENERATED_SESSION_NAME = /^(\d\d)(\d\d)_[0-9a-z]{0,5}$/
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/**
 * Whether a Session ID's own name has the exact shape Main generates rather than one chosen by a
 * person or an Agent. A chosen name of the same shape (`1219_work`) can't be told apart.
 */
export function isGeneratedSessionName(sessionId: string): boolean {
  const match = GENERATED_SESSION_NAME.exec(sessionId.split('/').pop() || '')
  if (!match) return false
  const month = Number(match[1]), day = Number(match[2])
  return month >= 1 && month <= 12 && day >= 1 && day <= DAYS_IN_MONTH[month - 1]
}

/**
 * A Session's title wherever it is listed or opened: its display name; "New session" for an
 * unnamed Session with a generated ID, whose ID stays available as secondary information;
 * otherwise `fallback` (default: the ID), which keeps names such as `main` or an Agent's
 * `<parent>-research` child. Display only: nothing is stored, so automatic titles still apply.
 */
export function sessionDisplayTitle(session: { id: string; displayName?: string | null } | null | undefined, fallback?: string): string {
  const name = session?.displayName?.trim()
  if (name) return name
  if (session && isGeneratedSessionName(session.id)) return t('sessionList.untitled')
  return fallback ?? session?.id ?? ''
}
