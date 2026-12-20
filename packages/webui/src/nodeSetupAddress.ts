// The New nodes dialog's checks on the Main server address a new Node will use.

/** Main's own listener, as New nodes' commands response describes it. */
export type NodeSetupListener = {
  /** Main listens on a loopback address: only this computer can connect. */
  localOnly: boolean
  /** The listener follows `bot.httpHost`; the Desktop app's doesn't. */
  configurable: boolean
  /** Main runs in a container; its own interface addresses aren't offered. */
  container?: boolean
  /** The configured public address (`url`), which reaches Main through a proxy or tunnel. */
  publicAddress?: string | null
  /** Hosts of this computer that another computer could use, without scheme or port. */
  networkAddresses: string[]
}

/** The host of an address, or null when it isn't an HTTP(S) URL. */
function addressUrl(address: string): URL | null {
  try {
    const url = new URL(address.trim())
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch { return null }
}

/**
 * The address's host when it can only reach the computer it is used on: `localhost` and its
 * subdomains, IPv4 `127.0.0.0/8` and IPv6 `::1`. Otherwise null.
 */
export function loopbackHost(address: string): string | null {
  const url = addressUrl(address)
  if (!url) return null
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return url.hostname
  if (host === '[::1]') return url.hostname
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return url.hostname
  return null
}

/** The address with its host replaced, keeping scheme, port and path. */
export function addressWithHost(address: string, host: string): string {
  const url = addressUrl(address)
  if (!url) return address
  url.hostname = host
  return url.toString().replace(/\/$/, '')
}
