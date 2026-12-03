/** The per-Node credential payload that explicit creation and reissue return (`androidPairing`). */
export type NodePairing = { type: string; version: number; baseUrl: string; nodeId: string; authToken: string }

/**
 * The Foxwarm Node desktop app's pairing link: `foxwarm-node://pair?p=` and the unpadded base64url
 * of the UTF-8 JSON of exactly the payload Main returned. The same text is the pairing code users
 * paste into the app. It is composed here and never sent to a server.
 */
export function nodeAppPairingLink(pairing: NodePairing): string {
  const bytes = new TextEncoder().encode(JSON.stringify(pairing))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return 'foxwarm-node://pair?p=' + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Asks the browser to hand the link to the app. The navigation leaves this page in place. */
export function openNodeAppPairingLink(link: string): void {
  const anchor = document.createElement('a')
  anchor.href = link
  anchor.click()
}

/** The first of `base`, `base-2`, `base-3`… that no listed Node uses. */
export function uniqueNodeName(base: string, existing: readonly string[]): string {
  const taken = new Set(existing)
  if (!taken.has(base)) return base
  let index = 2
  while (taken.has(`${base}-${index}`)) index++
  return `${base}-${index}`
}

/** The platform word of a Node that reported the desktop app, from its `launch.platform`. */
export function nodeAppPlatform(platform: string | undefined): 'windows' | 'macos' | null {
  return platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : null
}
