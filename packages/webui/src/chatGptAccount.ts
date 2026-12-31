import { useCallback, useEffect, useRef, useState } from 'react'
import { API_BASE_PATH } from './config'
import { t } from './i18n/core'

export const CHATGPT_SERVICE = 'chatgpt'
export const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage'

export interface ChatGptModel {
  id: string
  name: string
  contextLimit: number | null
}

export interface ChatGptSignIn {
  phase: 'waiting' | 'completing' | 'done' | 'failed'
  failure: string | null
  /** The browser can't return to this page's address; the user pastes where it ended. */
  paste: boolean
  /** The page to open, while the sign-in waits for it. */
  authorizationUrl: string | null
}

export interface ChatGptError { code?: string; message: string }

export interface ChatGptStatus {
  state: 'connected' | 'no-plan' | 'disconnected' | 'signed-out'
  email: string | null
  signIn: ChatGptSignIn | null
  models: ChatGptModel[]
  /** Listed since the user last saw the model list. */
  newModels: string[]
}

async function call(path = '', body?: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${API_BASE_PATH}/setup/chatgpt${path}`, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const data = await response.json().catch(() => ({}))
  if (response.ok) return data
  throw Object.assign(new Error(messageOf(data.code)), { code: data.code })
}

function messageOf(code: unknown): string {
  switch (code) {
    case 'sign-in-required': return t('setup.chatgpt.disconnectedBody')
    case 'not-eligible': return t('setup.chatgpt.notEligibleBody')
    case 'models': return t('setup.chatgpt.modelsFailed')
    case 'connection': return t('setup.chatgpt.unreachable')
    case 'not-revoked': return t('setup.chatgpt.notRevoked')
    case 'not-saved': return t('setup.chatgpt.notSaved')
    default: return t('setup.chatgpt.failedBody')
  }
}

/** The page address without a path below the deployment, for the loopback callback. */
const appUrl = () => new URL('.', new URL(API_BASE_PATH, location.href)).href

/** The installation's ChatGPT account and its running sign-in, which a reloaded page picks up again. */
export function useChatGptAccount(enabled: boolean) {
  const [status, setStatus] = useState<ChatGptStatus | null>(null)
  const [signingIn, setSigningIn] = useState(false)
  const [starting, setStarting] = useState(false)
  const [listing, setListing] = useState(false)
  const [error, setError] = useState<ChatGptError | null>(null)
  const apply = (data: unknown) => setStatus(data as ChatGptStatus)

  const refreshModels = useCallback(async () => {
    setListing(true); setError(null)
    try { apply(await call('/models', {})) } catch (cause) {
      setError(cause as ChatGptError)
      await call().then(apply).catch(() => {})
    } finally { setListing(false) }
  }, [])
  const load = useCallback(async () => {
    setError(null)
    const data = await call()
    apply(data)
    const phase = (data.signIn as ChatGptSignIn | null)?.phase
    if (phase === 'waiting' || phase === 'completing') setSigningIn(true)
    else if (data.state === 'connected') await refreshModels()
  }, [refreshModels])
  useEffect(() => {
    if (enabled) void load().catch(cause => setError(cause as ChatGptError))
  }, [enabled, load])

  const signIn = status?.signIn ?? null
  const pending = signingIn && !starting && (signIn?.phase === 'waiting' || signIn?.phase === 'completing')
  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => { void call().then(apply).catch(() => {}) }, 1000)
    return () => clearInterval(timer)
  }, [pending])
  const finished = signingIn && !starting && signIn?.phase === 'done'
  const listed = !!status?.models.length
  useEffect(() => {
    if (!finished) return
    setSigningIn(false)
    // The sign-in couldn't list the models: load them now, or show why that fails.
    if (!listed) void refreshModels()
  }, [finished, listed, refreshModels])

  /** Call it from a click, so the browser lets the page open. */
  const begin = async (another = false) => {
    const tab = window.open('', '_blank')
    if (tab) tab.opener = null
    setSigningIn(true); setStarting(true); setError(null)
    try {
      const started = await call('/sign-in', { pageUrl: appUrl(), another }) as unknown as ChatGptSignIn
      setStatus(previous => ({ state: 'signed-out', email: null, models: [], newModels: [], ...previous, signIn: started }))
      if (tab) tab.location.href = started.authorizationUrl!
    } catch (cause) {
      tab?.close()
      setError(cause as ChatGptError)
    } finally { setStarting(false) }
  }
  const cancel = useCallback(() => {
    setSigningIn(false); setError(null)
    void call('/sign-in/cancel', {}).then(apply).catch(() => {})
  }, [])
  // Leaving the page or dialog ends a sign-in nobody is waiting for.
  const active = useRef(false)
  active.current = signingIn
  useEffect(() => () => { if (active.current) void call('/sign-in/cancel', {}).catch(() => {}) }, [])

  /** False when the address doesn't belong to this sign-in. */
  const complete = async (address: string): Promise<boolean> => {
    try { apply(await call('/sign-in/complete', { address })); return true } catch (cause) {
      if ((cause as { code?: string }).code === 'address') return false
      throw cause
    }
  }
  /** Rejects when part of it failed; calling it again retries that part. */
  const signOut = async () => {
    try { apply(await call('/sign-out', {})) } catch (cause) {
      await call().then(apply).catch(() => {})
      throw cause
    }
  }
  const markModelsSeen = useCallback(() => { void call('/models/seen', {}).then(apply).catch(() => {}) }, [])
  return { status, signingIn, starting, listing, error, begin, cancel, complete, signOut, refreshModels, markModelsSeen }
}

export type ChatGptAccount = ReturnType<typeof useChatGptAccount>
