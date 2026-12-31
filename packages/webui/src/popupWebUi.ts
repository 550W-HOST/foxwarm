import type { SearchDraft } from './components/SearchView'
import { readManagementSection, type ManagementSection } from './management/sections'

export const FOXWARM_POPUP_VERSION = 1

export type FoxwarmPopupTarget =
  | { kind: 'chat'; sessionId: string; title?: string }
  | { kind: 'terminal'; terminalId: string; nodeId?: string; title?: string }
  | { kind: 'agents' }
  | { kind: 'manage'; section: ManagementSection }
  | { kind: 'search'; draft?: SearchDraft; submit?: boolean }
  | { kind: 'logs' }
  | { kind: 'tasks' }
  | { kind: 'proposals' }
  | { kind: 'nodes' }
  | { kind: 'overview' }
  | { kind: 'setup' }

const normalizeBoundedText = (value: string | null, maxLength: number): string | null => {
  if (!value) return null
  const normalized = value.trim()
  if (!normalized || normalized.length > maxLength || /[\u0000-\u001f\u007f]/.test(normalized)) return null
  return normalized
}

export function parseFoxwarmPopupTarget(search: string, hash = ''): FoxwarmPopupTarget | null {
  const params = new URLSearchParams(search)
  if (params.get('foxwarmPopupVersion') !== String(FOXWARM_POPUP_VERSION)) return null

  const kind = params.get('foxwarmPopup')
  if (kind === 'manage') {
    const section = readManagementSection(params.get('section'))
    return section ? { kind, section } : null
  }
  if (kind === 'agents') return { kind: 'agents' }
  if (kind === 'nodes') return { kind: 'nodes' }
  if (kind === 'overview') return { kind: 'overview' }
  if (kind === 'tasks') return { kind: 'tasks' }
  if (kind === 'proposals') return { kind: 'proposals' }
  if (kind === 'logs') return { kind: 'logs' }
  if (kind === 'search') {
    if (!hash) return { kind }
    const draft = new URLSearchParams(hash.slice(1))
    return { kind, draft: { query: draft.get('q') || '', agentName: draft.get('agent') || '', sessionId: draft.get('session') || '' }, submit: draft.has('submit') }
  }
  if (kind === 'setup') return { kind: 'setup' }

  const title = normalizeBoundedText(params.get('title'), 200)
  if (kind === 'chat') {
    const sessionId = normalizeBoundedText(params.get('sessionId'), 512)
    return sessionId ? { kind: 'chat', sessionId, ...(title ? { title } : {}) } : null
  }
  if (kind === 'terminal') {
    const terminalId = normalizeBoundedText(params.get('terminalId'), 512)
    const nodeId = normalizeBoundedText(params.get('nodeId'), 256)
    return terminalId ? { kind: 'terminal', terminalId, ...(nodeId ? { nodeId } : {}), ...(title ? { title } : {}) } : null
  }
  return null
}

export function makeFoxwarmPopupUrl(currentUrl: string | URL, target: FoxwarmPopupTarget): URL {
  const url = new URL(currentUrl.toString())
  url.hash = ''
  url.search = ''
  url.searchParams.set('foxwarmPopup', target.kind)
  url.searchParams.set('foxwarmPopupVersion', String(FOXWARM_POPUP_VERSION))
  // A search can contain private text. Keep it out of HTTP requests and server logs.
  if (target.kind === 'search' && target.draft) {
    const fragment = new URLSearchParams()
    if (target.draft.query) fragment.set('q', target.draft.query)
    if (target.draft.agentName) fragment.set('agent', target.draft.agentName)
    if (target.draft.sessionId) fragment.set('session', target.draft.sessionId)
    if (target.submit) fragment.set('submit', '1')
    url.hash = fragment.toString()
  }
  if (target.kind === 'manage') url.searchParams.set('section', target.section)
  if (target.kind === 'chat') url.searchParams.set('sessionId', target.sessionId)
  if (target.kind === 'terminal') {
    url.searchParams.set('terminalId', target.terminalId)
    if (target.nodeId) url.searchParams.set('nodeId', target.nodeId)
  }
  if ('title' in target && target.title) url.searchParams.set('title', target.title)
  return url
}