// A request the user edits and sends in a Session that may not exist yet.
import { prefillComposer } from './composerSubmissions'
import { API_BASE_PATH } from './config'
import { readSessionsById } from './globalSearch'
import { t } from './i18n/core'

/** Creates `main`, which a new installation doesn't have, unless it exists. */
async function ensureMain() {
  const [session] = await readSessionsById(['main'], new AbortController().signal)
  if (session) return
  const response = await fetch(`${API_BASE_PATH}/sessions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId: 'main', sessionId: 'main' }),
  })
  // Another tab may have created it since the check.
  if (response.status === 409 && await sessionExists('main')) return
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || t('agentCreation.error.createSession'))
}

/** Whether this exact Session exists; unknown counts as yes, so opening it can say what is wrong. */
export const sessionExists = (sessionId: string) =>
  readSessionsById([sessionId], new AbortController().signal).then(([session]) => !!session, () => true)

let drafting = false

/** Puts `text` in the composer of `main` and opens it. A second click while this runs does nothing. */
export async function draftInMain(text: string, onOpenSession: (sessionId: string) => void) {
  if (drafting) return
  drafting = true
  try { await ensureMain() } catch (cause) {
    window.alert(cause instanceof Error ? cause.message : String(cause))
    return
  } finally { drafting = false }
  prefillComposer('main', text)
  onOpenSession('main')
}
