import { useSyncExternalStore } from 'react'

// Whether this origin is a Foxwarm Cloud space. The sign-in page and the running app learn it from
// the public sign-in methods (`hosted: true`), an arriving grant or an account login, and remember
// it, so the next sign-in page and the startup screen can wear the Cloud's look from their first
// paint. File mode never sets it.
const CLOUD_SPACE_STORAGE_KEY = 'foxwarm_cloud_space_v1'

export function isCloudSpace(): boolean {
  try {
    return localStorage.getItem(CLOUD_SPACE_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export type SignInMethodsAnswer = Record<string, unknown>

/**
 * Asks `./api/auth/methods` (or the given URL) and settles the remembered answer from it. Returns the
 * answer's object, null for an answer that isn't one (file mode: 404, 401 or HTML), or undefined
 * without an answer: a network failure, timeout, server error or a body cut off after the headers.
 */
export async function fetchSignInMethods(url: string, signal: AbortSignal): Promise<SignInMethodsAnswer | null | undefined> {
  let ok: boolean
  let body: string
  try {
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal })
    if (response.status >= 500) return undefined
    ok = response.ok
    body = await response.text()
  } catch {
    return undefined
  }
  let answer: SignInMethodsAnswer | null = null
  if (ok) {
    try {
      const value: unknown = JSON.parse(body)
      if (value && typeof value === 'object' && !Array.isArray(value)) answer = value as SignInMethodsAnswer
    } catch {
      /* Not a methods answer. */
    }
  }
  rememberCloudSpace(answer?.hosted === true)
  return answer
}

// The running app's answer from the server: whether this origin is a Cloud space. Unlike the
// remembered hint above, which only styles first paints, it decides which menu entries show.
let hostedSpace = false
let accountSpace = false
let accountsUrl: string | null = null
export const offersAccounts = (answer: SignInMethodsAnswer | null | undefined) =>
  typeof answer?.accountsUrl === 'string' && Array.isArray(answer.providers) && answer.providers.length > 0
const hostedListeners = new Set<() => void>()

/** Asks `./api/auth/methods` once per app start; without an answer the Cloud entries stay hidden. */
export async function learnHostedSpace(url: string): Promise<void> {
  const answer = await fetchSignInMethods(url, new AbortController().signal)
  if (answer === undefined) return
  hostedSpace = answer?.hosted === true
  accountSpace = offersAccounts(answer)
  accountsUrl = accountSpace ? answer!.accountsUrl as string : null
  for (const listener of hostedListeners) listener()
}

/** The account site that opens this space, where the server names one. */
export function useAccountsUrl(): string | null {
  return useSyncExternalStore(listener => { hostedListeners.add(listener); return () => { hostedListeners.delete(listener) } }, () => accountsUrl)
}

export function useAccountSpace(): boolean {
  return useSyncExternalStore(listener => { hostedListeners.add(listener); return () => { hostedListeners.delete(listener) } }, () => accountSpace)
}

/** Whether the server said this is a Cloud space. */
export function useHostedSpace(): boolean {
  return useSyncExternalStore(listener => { hostedListeners.add(listener); return () => { hostedListeners.delete(listener) } }, () => hostedSpace)
}

/** Foxwarm Cloud's help page on the website, in the page's language. */
export const cloudHelpUrl = (locale: string) =>
  locale === 'zh-CN' ? 'https://foxwarm.net/zh/docs/cloud/' : 'https://foxwarm.net/docs/cloud/'

export function rememberCloudSpace(cloud: boolean): void {
  try {
    if (cloud) localStorage.setItem(CLOUD_SPACE_STORAGE_KEY, '1')
    else localStorage.removeItem(CLOUD_SPACE_STORAGE_KEY)
  } catch {
    /* Without storage, each page finds out again. */
  }
}
