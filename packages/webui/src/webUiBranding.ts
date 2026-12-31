import { API_BASE_PATH } from './config'

export type WebUiBranding = { instanceName: string; tabIcon: string }

export function normalizeWebUiBranding(value: unknown): WebUiBranding {
  const raw = value && typeof value === 'object' ? value as Partial<WebUiBranding> : {}
  return {
    instanceName: typeof raw.instanceName === 'string' ? raw.instanceName : '',
    tabIcon: typeof raw.tabIcon === 'string' ? raw.tabIcon : '',
  }
}

export async function saveWebUiBranding(value: WebUiBranding): Promise<WebUiBranding> {
  const response = await fetch(`${API_BASE_PATH}/webui/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  })
  const data = await response.json().catch(() => null)
  const settings = data?.settings
  if (!response.ok || typeof settings?.instanceName !== 'string' || typeof settings?.tabIcon !== 'string') {
    throw new Error(typeof data?.error === 'string' ? data.error : undefined)
  }
  return { instanceName: settings.instanceName, tabIcon: settings.tabIcon }
}

/** The browser tab's title. `page` is the Session or page shown, if one is. */
export function webUiTitle(instanceName: string, page?: string) {
  const name = instanceName.trim()
  if (page?.trim()) return `${page.trim()} · ${name || 'Foxwarm'}`
  return name ? `${name} · Foxwarm` : 'Foxwarm'
}

const CUSTOM_FAVICON_LINK_ID = 'foxwarm-custom-favicon'

type OriginalFaviconLink = {
  link: HTMLLinkElement
  rel: string
  href: string | null
  type: string | null
  sizes: string | null
}

let originalFaviconLinks: OriginalFaviconLink[] | null = null

function escapeSvgText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function buildSvgFaviconDataUrl(label: string): string | null {
  const trimmed = label.trim()
  if (!trimmed) return null

  try {
    const glyphCount = Array.from(trimmed).length
    const fontSize = glyphCount <= 1 ? 92 : glyphCount <= 2 ? 76 : glyphCount <= 4 ? 54 : 38
    const svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">',
      '<rect width="128" height="128" fill="transparent"/>',
      `<text x="64" y="68" text-anchor="middle" dominant-baseline="middle" font-size="${fontSize}" font-family="Apple Color Emoji, Segoe UI Emoji, Noto Color Emoji, sans-serif">${escapeSvgText(trimmed)}</text>`,
      '</svg>',
    ].join('')
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  } catch (error) {
    console.warn('Failed to build custom favicon', error)
    return null
  }
}

export function applyCustomTabIcon(tabIcon: string) {
  const trimmed = tabIcon.trim()
  const customLink = document.getElementById(CUSTOM_FAVICON_LINK_ID)

  if (!trimmed) {
    customLink?.remove()
    originalFaviconLinks?.forEach((item) => {
      item.link.rel = item.rel
      if (item.href === null) item.link.removeAttribute('href')
      else item.link.href = item.href
      if (item.type === null) item.link.removeAttribute('type')
      else item.link.type = item.type
      if (item.sizes === null) item.link.removeAttribute('sizes')
      else item.link.setAttribute('sizes', item.sizes)
    })
    originalFaviconLinks = null
    return
  }

  const href = buildSvgFaviconDataUrl(trimmed)
  if (!href) {
    customLink?.remove()
    return
  }

  if (!originalFaviconLinks) {
    originalFaviconLinks = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'))
      .filter((link) => link.id !== CUSTOM_FAVICON_LINK_ID)
      .map((link) => ({
        link,
        rel: link.rel,
        href: link.getAttribute('href'),
        type: link.getAttribute('type'),
        sizes: link.getAttribute('sizes'),
      }))
  }

  const link = customLink instanceof HTMLLinkElement ? customLink : document.createElement('link')
  link.id = CUSTOM_FAVICON_LINK_ID
  link.rel = 'icon'
  link.type = 'image/svg+xml'
  link.sizes = 'any'
  link.href = href

  if (!link.parentNode) {
    document.head.appendChild(link)
  }

  // Some browsers keep using the first eligible favicon link instead of a new
  // one appended later, especially when the document already has multiple PNG
  // and SVG favicon candidates. Point every ordinary favicon candidate at the
  // same generated icon so the tab updates consistently.
  originalFaviconLinks.forEach((item) => {
    item.link.rel = 'icon'
    item.link.type = 'image/svg+xml'
    item.link.setAttribute('sizes', 'any')
    item.link.href = href
  })
}
