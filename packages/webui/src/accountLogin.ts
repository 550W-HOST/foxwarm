// A browser signed in through a Foxwarm Cloud account (hosted) holds its own revocable login.
// The authenticated session payload names the account; this module keeps it for the WebUI.
import { API_BASE_PATH } from './config'
import { clearBrowserAuth, setSigningOut } from './browserAuth'
import { clearPendingQueues } from './pendingStore'
import { releaseModelsDraft } from './management/modelsDraft'
import { disconnectPush } from './pushDevice'

/** The signed-in account as the menu shows it: name, picture and the sign-in it came through. */
export interface SignedInAccount {
  displayName: string
  avatarUrl: string | null
  provider: 'github' | 'google' | null
  handle: string | null
}

let accountId: string | null = null
let account: SignedInAccount | null = null

/** Reads the session payload's `account` (`{displayName,avatarUrl,identities}`); null when absent or malformed. */
export function readSignedInAccount(value: unknown): SignedInAccount | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const identity = Array.isArray(raw.identities) ? raw.identities.find(item => item && typeof item === 'object') as Record<string, unknown> | undefined : undefined
  const provider = identity?.provider === 'github' || identity?.provider === 'google' ? identity.provider : null
  const handle = typeof identity?.value === 'string' && identity.value ? identity.value : null
  const displayName = typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : handle
  if (!displayName) return null
  return { displayName, avatarUrl: typeof raw.avatarUrl === 'string' && raw.avatarUrl ? raw.avatarUrl : null, provider, handle }
}

/** Set once at boot from `./api/auth/session`; null for instance and scoped tokens. */
export function setAccountLogin(id: string | null, profile?: unknown) {
  accountId = id
  account = id === null ? null : readSignedInAccount(profile)
}

export const accountLoginId = () => accountId

export const signedInAccount = () => account

/**
 * Whether this browser's login can sign out: an account login, or any login to a Cloud space
 * (`hosted`, from useHostedSpace; its access token then only forgets this browser's sign-in).
 * File mode keeps no sign-out.
 */
export const canSignOut = (hosted: boolean) => accountId !== null || hosted

/**
 * Signs this browser out and opens the sign-in page. An account login is revoked on the server
 * first: a refused revocation keeps the browser signed in so the user can try again, and an
 * already revoked login (401) is simply forgotten. An access token has nothing to revoke, so it
 * is only forgotten here.
 */
export async function signOutAccount(): Promise<boolean> {
  // Revocation ends the live connection, whose login check must not redirect ahead of us: the
  // Models draft would still be protected and the browser would ask a second time.
  setSigningOut(true)
  await disconnectPush().catch(() => {})
  if (accountId !== null) {
    try {
      const response = await fetch(`${API_BASE_PATH}/auth/signout`, { method: 'POST', credentials: 'same-origin', cache: 'no-store' })
      if (!response.ok && response.status !== 401) { setSigningOut(false); return false }
    } catch {
      setSigningOut(false)
      return false
    }
  }
  // The next account on this browser starts with an empty log.
  await window.foxwarmLog?.clear(true)
  await clearPendingQueues().catch(() => {})
  clearBrowserAuth()
  // Sign-out already asked before revoking access; don't prompt again on the redirect.
  releaseModelsDraft()
  location.replace('login.html')
  return true
}
