export function isValidPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535
}

/** A local path on the preview host: one leading slash, no scheme-relative or backslash forms. */
export function isLocalPreviewPath(path: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^\/(?![/\\])/.test(path) && !/[\\\u0000-\u001f\u007f]/.test(path)
}

/** Where a page URL on the machine that runs the work points: its port and its local path. */
export type LocalPage = { port: number; path: string; hash: string }

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]'])

/**
 * An `http` URL on the machine's own address, as a dev server prints it; null for any other link,
 * and for text with a bare space, which says something about the address.
 */
export function parseLocalPage(href: string): LocalPage | null {
  if (!/^http:\/\/\S+$/i.test(href)) return null
  try {
    const url = new URL(href)
    const port = Number(url.port || 80)
    const path = url.pathname + url.search
    if (!LOCAL_HOSTS.has(url.hostname) || url.username || url.password || !isValidPort(port) || !isLocalPreviewPath(path)) return null
    return { port, path, hash: url.hash }
  } catch { return null }
}
