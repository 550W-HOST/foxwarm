// The New nodes dialog's checks on the Main server address a new Node will use.

import type { RestartGuide } from './components/RestartSteps'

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
  /** This computer has a public IPv4 address of its own. */
  publicNetwork?: boolean
  /** The public IPv4 addresses among this computer's own, whether or not Main is open on them. */
  publicAddresses?: string[]
  /** The port Main listens on, which a proxy in front of it doesn't share. */
  port?: number
  /**
   * "Allow other devices to connect": whether they can now, whether the saved setting lets them
   * after the next start, and whether this computer has moved to a network Main doesn't serve
   * yet. With `offOnly` it can only be turned off, as on a computer directly on the internet.
   * Null where Main is reached another way (a proxy, a container).
   */
  networkAccess?: { open: boolean; saved: boolean; changed?: boolean; offOnly?: boolean } | null
  restart?: RestartGuide | null
}

/**
 * The page is open on the computer that runs Foxwarm, as far as its address tells. Anywhere else
 * Main is already reachable from another device, so opening it isn't a question.
 */
export const onMainComputer = () => !!loopbackHost(window.location.origin)

/** What New nodes says about letting other devices connect: the switch, the public-network advice or nothing. */
export function networkAccessView(listener: NodeSetupListener | undefined): 'switch' | 'public' | null {
  if (!listener || !onMainComputer()) return null
  if (listener.networkAccess) return 'switch'
  const proxied = listener.publicAddress && !loopbackHost(listener.publicAddress)
  return listener.localOnly && listener.publicNetwork && !proxied ? 'public' : null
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

/**
 * The address leads to Main's own listener on this computer, by loopback or one of its network
 * addresses, so another computer needs the listener opened. Anything else, such as a reverse
 * proxy or tunnel the user entered, reaches Main its own way.
 */
export function usesOwnListener(address: string, listener: NodeSetupListener | undefined): boolean {
  return !!loopbackHost(address) || !!listener && atOwnPort(address, listener.networkAddresses, listener.port)
}

/** Main itself only speaks HTTP, so an HTTPS address reaches it through a proxy. */
function atOwnPort(address: string, hosts: string[], port: number | undefined): boolean {
  const url = addressUrl(address)
  return url?.protocol === 'http:' && hosts.includes(url.hostname) && Number(url.port || 80) === port
}

/**
 * The address is Main's own unencrypted listener on the internet. No Node credential is created
 * for it, wherever the page is open and whether or not the switch shows or Main is open now.
 */
export const usesPublicListener = (address: string, listener: NodeSetupListener | undefined) =>
  atOwnPort(address, listener?.publicAddresses ?? [], listener?.port)

/**
 * A pairing code for another computer can't carry the address: it is loopback, which would be that
 * computer itself, Main's public listener, or a listener that accepts only this computer so far.
 */
export const blockedElsewhere = (address: string, listener: NodeSetupListener | undefined) =>
  !!loopbackHost(address) || usesPublicListener(address, listener) || waitsForSwitch(address, listener)

/** The address works for other computers once the switch above is on. */
export const waitsForSwitch = (address: string, listener: NodeSetupListener | undefined) =>
  !!listener?.localOnly && networkAccessView(listener) === 'switch' && !listener.networkAccess?.offOnly && usesOwnListener(address, listener)

/** The address with its host replaced, keeping scheme, port and path. */
export function addressWithHost(address: string, host: string): string {
  const url = addressUrl(address)
  if (!url) return address
  url.hostname = host
  return url.toString().replace(/\/$/, '')
}
