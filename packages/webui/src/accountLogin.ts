// A browser signed in through a Foxwarm Cloud account (hosted) holds its own revocable login.
// The authenticated session payload names the account; this module keeps it for the WebUI.
import { API_BASE_PATH } from './config'
import { clearBrowserAuth } from './browserAuth'
import { releaseModelsDraft } from './management/modelsDraft'

let accountId: string | null = null

/** Set once at boot from `./api/auth/session`; null for instance and scoped tokens. */
export function setAccountLogin(id: string | null) {
  accountId = id
}

export const accountLoginId = () => accountId

/**
 * Revokes this browser's account login on the server, then forgets it locally and opens the sign-in
 * page. A refused revocation keeps the browser signed in so the user can try again; an already
 * revoked login (401) is simply forgotten.
 */
export async function signOutAccount(): Promise<boolean> {
  try {
    const response = await fetch(`${API_BASE_PATH}/auth/signout`, { method: 'POST', credentials: 'same-origin', cache: 'no-store' })
    if (!response.ok && response.status !== 401) return false
  } catch {
    return false
  }
  clearBrowserAuth()
  // Sign-out already asked before revoking access; don't prompt again on the redirect.
  releaseModelsDraft()
  location.replace('login.html')
  return true
}
