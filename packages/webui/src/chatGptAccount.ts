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
}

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
    default: return t('setup.chatgpt.failedBody')
  }
}

/** The page address without a path below the deployment, for the loopback callback. */
const appUrl = () => new URL('.', new URL(API_BASE_PATH, location.href)).href

/** The installation's ChatGPT account and this page's sign-in, if it started one. */
export function useChatGptAccount(enabled: boolean) {
  const [status, setStatus] = useState<ChatGptStatus | null>(null)
  const [signingIn, setSigningIn] = useState(false)
  const [link, setLink] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const apply = (data: unknown) => setStatus(data as ChatGptStatus)

  const refreshModels = useCallback(async () => {
    try { apply(await call('/models', {})); setError(null) } catch (cause) {
      setError((cause as Error).message)
      apply(await call())
    }
  }, [])
  useEffect(() => {
    if (!enabled) return
    let current = true
    void call().then(data => {
      if (!current) return
      apply(data)
      if (data.state === 'connected') return refreshModels()
    }).catch(cause => { if (current) setError((cause as Error).message) })
    return () => { current = false }
  }, [enabled, refreshModels])

  const signIn = status?.signIn ?? null
  const pending = signingIn && !!link && (signIn?.phase === 'waiting' || signIn?.phase === 'completing')
  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => { void call().then(apply).catch(() => {}) }, 1000)
    return () => clearInterval(timer)
  }, [pending])
  useEffect(() => {
    if (signingIn && link && signIn?.phase === 'done') { setSigningIn(false); setLink(null) }
  }, [link, signIn?.phase, signingIn])

  /** Call it from a click, so the browser lets the page open. */
  const begin = async (another = false) => {
    const tab = window.open('', '_blank')
    if (tab) tab.opener = null
    setSigningIn(true); setLink(null); setError(null)
    try {
      const { authorizationUrl, ...started } = await call('/sign-in', { pageUrl: appUrl(), another })
      setStatus(previous => ({
        state: 'signed-out', email: null, models: [], newModels: [], ...previous, signIn: started as unknown as ChatGptSignIn,
      }))
      setLink(authorizationUrl as string)
      if (tab) tab.location.href = authorizationUrl as string
    } catch (cause) {
      tab?.close()
      setError((cause as Error).message)
    }
  }
  const cancel = useCallback(() => {
    setSigningIn(false); setLink(null); setError(null)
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
  const signOut = async () => { apply(await call('/sign-out', {})) }
  const markModelsSeen = useCallback(() => { void call('/models/seen', {}).then(apply).catch(() => {}) }, [])
  return { status, signingIn, link, error, begin, cancel, complete, signOut, refreshModels, markModelsSeen }
}

export type ChatGptAccount = ReturnType<typeof useChatGptAccount>
