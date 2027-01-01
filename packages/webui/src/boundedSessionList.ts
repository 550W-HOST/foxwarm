import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_PATH } from './config'
import type { Session } from './components/SessionListCore'
import { createSessionListRefreshScheduler, requestSessionListStreamOpenResync, type SessionListRefreshScheduler } from './sessionListRefresh'
import { loadStoredSessionListGrouping, type SessionListGroup, type SessionListGrouping, type SessionListOrderMode } from './sessionListPresentation'
import { INITIAL_BRANCH_WINDOW, OPENED_BRANCH_WINDOW, type BranchReplayRequest, applyExactMissTombstone, branchCountBase, branchExpansionTarget, captureExactAliasKeys, chunkBoundedIds, createEpochRows, mergeDeltaRows, mergeHttpRows, preserveKnownChildTotals, preserveKnownSequenceMessageCounts, pruneEpochRows, replayCursorBranches, replayCursorWindow, trackHttpRowsRequest } from './boundedSessionReplay'
import { dispatchSessionIdleDeleted } from './sessionIdleAttention'
import { webUiRealtime } from './realtime'

export interface BoundedChildPage { parentSessionId: string; ids: string[]; total: number; nextCursor: string | null }
export interface BoundedBranchLoadState { status: 'loading' | 'error'; message?: string }
/** Whether the list's top level has loaded: its root window, or the results of the current search. */
export interface BoundedListLoadState { status: 'loading' | 'ready' | 'error' }
const LIST_LOADING: BoundedListLoadState = { status: 'loading' }
const LIST_READY: BoundedListLoadState = { status: 'ready' }
const LIST_FAILED: BoundedListLoadState = { status: 'error' }
/** One loaded window of a Sidebar group's members, in server order. */
export interface BoundedGroupPage { key: string; ids: string[]; total: number; nextCursor: string | null }
interface SidebarPayload { version: 1; sessions: Session[]; nextCursor: string | null; reset?: boolean
  children?: Array<{ parentSessionId: string; sessions: Session[]; total: number }>
  focus?: Array<{ session: Session | null }>; pathContext?: Array<{ session: Session | null }>; forcedChildren?: Record<string, string[]>
  groups?: SessionListGroup[]; presentationGroups?: Record<string, string>; questionSessions?: Session[] }
interface CacheState { missingExactIds: string[]; rows: Map<string, Session>; rootIds: string[]; rootCursor: string | null; rootTarget: number
  childPages: Map<string, BoundedChildPage>; previewParents: Set<string>; ownedBranches: Map<string, number>
  forcedChildren: Record<string, string[]>; searchIds: string[] | null; descendantBusy: Map<string, number>; descendantRunning: Map<string, number>; invalidationVersion: number
  groups: SessionListGroup[]; groupPages: Map<string, BoundedGroupPage>; rootGroups: Record<string, string>; exactGroups: Record<string, string>
  /** Sessions with open questions, from the first Sidebar page; elevated wherever they sit. */
  questionIds: string[]
  /** The current mode and grouping's root window; a refresh after it loaded keeps `ready`. */
  rootLoad: BoundedListLoadState
  /** The last settled search and its query; `searchIds` are that query's results once it is `ready`. */
  searchLoad: { query: string; state: BoundedListLoadState } | null }
const emptyState = (rootTarget: number): CacheState => ({ missingExactIds: [], rows: new Map(), rootIds: [], rootCursor: null, rootTarget,
  childPages: new Map(), previewParents: new Set(), ownedBranches: new Map(), forcedChildren: {}, searchIds: null,
  descendantBusy: new Map(), descendantRunning: new Map(), invalidationVersion: 0, groups: [], groupPages: new Map(), rootGroups: {}, exactGroups: {}, questionIds: [], rootLoad: LIST_LOADING, searchLoad: null })
/** Members a group's `Show N more` adds, as for a branch. */
export const GROUP_PAGE_STEP = 10
/** A group's disclosure chosen by hand; without one a group is open while its window has rows. */
export type BoundedGroupDisclosure = 'collapsed' | 'expanded'
// Group disclosure was stored per grouping until groups followed the branch rules, which keep
// disclosure in memory. Finished Sessions left unread moved to the server (`sessionSeen.ts`). The
// retired keys are removed once.
function retireStoredGroupDisclosure() { try { localStorage.removeItem('foxwarm_session_list_collapsed_groups_v1'); localStorage.removeItem('foxwarm_session_idle_unread_v1') } catch { /* Nothing to retire. */ } }
const dedupe = (ids: Iterable<string>) => [...new Set(ids)]
function responseError(response: Response): Promise<Error> { return response.json().catch(() => ({})).then(body => new Error(body?.error || `Request failed (${response.status})`)) }
async function fetchJson(path: string, init?: RequestInit): Promise<any> { const response = await fetch(`${API_BASE_PATH}${path}`, init); if (!response.ok) throw await responseError(response); return response.json() }
function currentWatchIds(): string[] { try { const value = JSON.parse(localStorage.getItem('foxwarm_session_idle_notifications_v1') || '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [] } catch { return [] } }
function structuralIds(state: Pick<CacheState, 'rootIds'|'childPages'|'forcedChildren'|'groupPages'|'questionIds'|'rootGroups'>): string[] {
  // A grouped list also owns the first row of each focus path, which its group shows even
  // outside the group's loaded window.
  const ids = [...state.rootIds, ...state.questionIds, ...Object.keys(state.rootGroups)]
  for (const page of state.groupPages.values()) ids.push(...page.ids)
  for (const page of state.childPages.values()) ids.push(page.parentSessionId, ...page.ids)
  for (const [parent, children] of Object.entries(state.forcedChildren)) ids.push(parent, ...children)
  return dedupe(ids)
}
function ownedKeepIds(state: CacheState, exactIds: readonly string[]): Set<string> {
  return new Set([...structuralIds(state), ...exactIds, ...(state.searchIds || [])])
}
function clearBranchOwnership(current: CacheState): CacheState {
  return { ...current, childPages: new Map(), previewParents: new Set(), ownedBranches: new Map(), forcedChildren: {}, descendantBusy: new Map(), descendantRunning: new Map() }
}
// A new mode or grouping owns none of the previous view's windows: it loads (or fails) in their place.
// Rows stay in the cache for exact and notification consumers.
function clearRootView(current: CacheState, rootTarget: number): CacheState {
  return { ...clearBranchOwnership(current), rootIds: [], rootCursor: null, rootTarget, groups: [], groupPages: new Map(), rootGroups: {}, questionIds: [], rootLoad: LIST_LOADING }
}

export type BoundedGlobalSummary = {
  total: number
  busy: number
}

/** Server-side Sidebar grouping: group headers, their loaded member windows and controls. */
export interface BoundedSessionGroupView { grouping: SessionListGrouping; groups: SessionListGroup[]; pages: Map<string, BoundedGroupPage>
  presentationGroups: Record<string, string>; disclosure: ReadonlyMap<string, BoundedGroupDisclosure>
  setGrouping: (grouping: SessionListGrouping) => void; expandGroup: (key: string) => void; collapseGroup: (key: string) => void
  /** Reopens a group the user collapsed, for the current Session's path; its window stays as it was. */
  revealGroup: (key: string) => void; loadMoreGroup: (key: string) => void }

export interface BoundedSessionListController { missingExactIds: string[]; sessions: Session[]; knownSessions: Session[]; mode: SessionListOrderMode; query: string; groupView: BoundedSessionGroupView
  hasMoreRoots: boolean; childPages: Map<string, BoundedChildPage>; branchLoadStates: Map<string, BoundedBranchLoadState>; descendantBusy: Map<string, number>;
  /** Per Session, the descendants whose work goes on, as the Session panel counts them. */
  descendantRunning: Map<string, number>; invalidationVersion: number
  setMode: (mode: SessionListOrderMode) => void; setQuery: (query: string) => void; loadMoreRoots: () => Promise<void>
  loadMoreChildren: (id: string) => Promise<void>; expandBranch: (id: string) => Promise<void>; expandBranches: (ids: string[]) => Promise<void>; retryBranch: (id: string) => Promise<void>; collapseBranch: (id: string) => void
  refresh: () => Promise<void>; invalidate: () => void; globalSummary: BoundedGlobalSummary | null
  /** The top level's load state for the current mode, grouping and search. */
  loadState: BoundedListLoadState; retryLoad: () => void }

export function useBoundedSessionList(options: { focusIds: string[]; exactIds?: string[]; rootLimit?: number; childLimit?: number; childWindow?: 'recent'; connectStream?: boolean; includeGlobalSummary?: boolean; includeIdleWatches?: boolean; groupable?: boolean }): BoundedSessionListController {
  const rootLimit = options.rootLimit || 50; const childLimit = options.childLimit || 5
  // With `recent`, a branch's first child window holds the children active in the last 24 hours (none to five) instead of a fixed count;
  // a branch the user opens by hand shows at least three of its most recent children.
  const childWindow = options.childWindow
  const initialBranchTarget = useCallback((loaded: number, opened = false) => childWindow === 'recent' ? (opened ? OPENED_BRANCH_WINDOW : INITIAL_BRANCH_WINDOW) : Math.max(childLimit, loaded), [childWindow, childLimit])
  const [mode, setModeState] = useState<SessionListOrderMode>('time'); const [query, setQueryState] = useState('')
  const [grouping, setGroupingState] = useState<SessionListGrouping>(() => options.groupable ? loadStoredSessionListGrouping() : 'none')
  // Groups follow the branch rules: an initial window of recently active members, a hand-opened
  // minimum, explicit counts kept across refreshes, and disclosure held in memory.
  const [groupDisclosure, setGroupDisclosureState] = useState<Map<string, BoundedGroupDisclosure>>(() => { retireStoredGroupDisclosure(); return new Map() })
  const groupDisclosureRef = useRef(groupDisclosure)
  const groupTargetsRef = useRef<Map<string, number>>(new Map())
  const setGroupDisclosure = useCallback((next: Map<string, BoundedGroupDisclosure>) => { groupDisclosureRef.current = next; setGroupDisclosureState(next) }, [])
  const resetGroupIntent = useCallback(() => { groupTargetsRef.current = new Map(); setGroupDisclosure(new Map()) }, [setGroupDisclosure])
  const [watchIds, setWatchIds] = useState<string[]>(() => options.includeIdleWatches !== false ? currentWatchIds() : []); const [state, setState] = useState(() => emptyState(rootLimit))
  const [branchLoadStates, setBranchLoadStates] = useState<Map<string, BoundedBranchLoadState>>(new Map())
  const [globalSummary, setGlobalSummary] = useState<BoundedGlobalSummary | null>(null)
  const stateRef = useRef(state); stateRef.current = state; const queryRef = useRef(query); queryRef.current = query
  const rowStoreRef = useRef(createEpochRows<Session>()); const windowGenerationRef = useRef(0); const exactGenerationRef = useRef(0)
  const searchGenerationRef = useRef(0); const badgeGenerationRef = useRef(0); const summaryGenerationRef = useRef(0)
  const branchTargetsRef = useRef<Map<string, number>>(new Map()); const branchLoadGenerationRef = useRef(0)
  const continuations = useRef(new Map<string, symbol>())
  const schedulerRef = useRef<SessionListRefreshScheduler | null>(null)
  const refreshRef = useRef<() => Promise<void>>(async () => {})
  const invalidationIdentityRef = useRef<string | null>(null)
  const mountedRef = useRef(false); const ownerEpochRef = useRef(0); const lastResyncedSocketGenerationRef = useRef<number | null>(null)
  const isCurrentOwner = useCallback((ownerEpoch: number) => mountedRef.current && ownerEpochRef.current === ownerEpoch, [])
  const reportErrorIfCurrent = useCallback((label: string, error: unknown, ownerEpoch: number, generation: number, generationRef: { current: number }) => {
    if (mountedRef.current && ownerEpochRef.current === ownerEpoch && generationRef.current === generation) console.error(label, error)
  }, [])
  const focusIds = useMemo(() => dedupe(options.focusIds.filter(Boolean)).slice(0, 8), [options.focusIds.join('\0')])
  // Exact lookup/subscription ownership is a set, not focus-first presentation order.
  const exactIds = useMemo(() => dedupe([...focusIds, ...(options.exactIds || []), ...watchIds].filter(Boolean)).sort(), [focusIds.join('\0'), (options.exactIds || []).join('\0'), watchIds.join('\0')])
  const exactIdsRef = useRef(exactIds); exactIdsRef.current = exactIds

  useEffect(() => {
    ++ownerEpochRef.current
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      ++ownerEpochRef.current
      ++windowGenerationRef.current; ++branchLoadGenerationRef.current; ++exactGenerationRef.current
      ++searchGenerationRef.current; ++badgeGenerationRef.current; ++summaryGenerationRef.current
    }
  }, [])

  useEffect(() => { const update = () => setWatchIds(options.includeIdleWatches !== false ? currentWatchIds() : []); update(); window.addEventListener('foxwarm-idle-watch-changed', update); window.addEventListener('storage', update)
    return () => { window.removeEventListener('foxwarm-idle-watch-changed', update); window.removeEventListener('storage', update) } }, [])

  const publish = useCallback((next: CacheState, httpRows: Session[], startEpoch: number) => {
    if (!mountedRef.current) return
    mergeHttpRows(rowStoreRef.current, httpRows, startEpoch); pruneEpochRows(rowStoreRef.current, ownedKeepIds(next, exactIdsRef.current)); next.rows = new Map(rowStoreRef.current.rows); stateRef.current = next; setState(next)
  }, [])

  const collectRoots = useCallback(async (target: number) => {
    const result = await replayCursorWindow<Session>({ targetCount: target, pageCap: 100, fetchPage: async (cursor, limit) => {
      const params = new URLSearchParams({ mode, limit: String(limit), childLimit: String(childLimit) }); if (cursor) params.set('cursor', cursor)
      if (childWindow) params.set('childWindow', childWindow)
      if (grouping !== 'none') params.set('group', grouping)
      for (const id of focusIds) params.append('focusSessionId', id)
      const payload = await fetchJson(`/session-list/sidebar?${params}`) as SidebarPayload
      return { ...payload, items: payload.sessions, nextCursor: payload.nextCursor }
    } })
    const pages = result.pages as Array<SidebarPayload & { items: Session[] }>; const rows: Session[] = [...result.items]
    const childPages = new Map<string, BoundedChildPage>(); const previewParents = new Set<string>(); let forcedChildren: Record<string, string[]> = {}
    // A grouped Sidebar pages its pinned rows here; group headers come with the first page.
    const groups = grouping === 'none' ? [] : pages[0]?.groups || []; let rootGroups: Record<string, string> = {}
    const questionSessions = pages[0]?.questionSessions || []; rows.push(...questionSessions)
    for (const page of pages) { for (const group of page.children || []) { previewParents.add(group.parentSessionId); childPages.set(group.parentSessionId, { parentSessionId: group.parentSessionId, ids: group.sessions.map(row => row.id), total: group.total, nextCursor: null }); rows.push(...group.sessions) }
      rows.push(...(page.focus || []).flatMap(item => item.session ? [item.session] : []), ...(page.pathContext || []).flatMap(item => item.session ? [item.session] : [])); forcedChildren = { ...forcedChildren, ...(page.forcedChildren || {}) }; rootGroups = { ...rootGroups, ...(page.presentationGroups || {}) } }
    return { rootIds: result.items.map(row => row.id), rootCursor: result.nextCursor, childPages, previewParents, forcedChildren, rows, revision: result.revision, groups, rootGroups, questionIds: questionSessions.map(row => row.id) }
  }, [mode, grouping, childLimit, childWindow, focusIds.join('\0')])

  // Member windows of every expanded group, with the child previews of their rows.
  const collectGroups = useCallback(async (groups: SessionListGroup[]) => {
    const previews = new Map<string, { sessions: Session[]; total: number }>()
    const targets = new Map(groups.filter(group => groupDisclosureRef.current.get(group.key) !== 'collapsed').map(group => [group.key, groupTargetsRef.current.get(group.key) ?? INITIAL_BRANCH_WINDOW]))
    if (grouping === 'none' || !targets.size) return { pages: new Map<string, BoundedGroupPage>(), previews, rows: [] as Session[] }
    const replay = await replayCursorBranches<Session>({ targets, pageCap: 100, parentBatchCap: 20, independentWindows: true,
      fetchBatch: async (keys, limit) => { const payload = await fetchJson('/session-list/group-pages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ group: grouping, mode, limit, childLimit, ...(childWindow ? { childWindow } : {}), groups: keys.map((item: BranchReplayRequest) => ({ key: item.parentSessionId, ...(item.cursor ? { cursor: item.cursor } : {}), ...(item.window ? { window: item.window } : {}) })) }) })
        for (const preview of payload.children || []) previews.set(preview.parentSessionId, { sessions: preview.sessions, total: preview.total })
        return { reset: payload.reset, revision: payload.revision, groups: (payload.groups || []).map((group: any) => ({ parentSessionId: group.key, items: group.sessions, nextCursor: group.nextCursor, total: group.total })) } } })
    const pages = new Map<string, BoundedGroupPage>(); const rows: Session[] = []
    for (const [key, page] of replay) { pages.set(key, { key, ids: page.items.map(row => row.id), total: page.total, nextCursor: page.nextCursor }); rows.push(...page.items) }
    return { pages, previews, rows }
  }, [mode, grouping, childLimit, childWindow])

  const collectBranches = useCallback(async (targets: Map<string, number>) => replayCursorBranches<Session>({ targets, pageCap: 20, singleParentCap: 400, parentBatchCap: 20, independentWindows: true,
    fetchBatch: async (parents, limit) => { const payload = await fetchJson('/session-list/children', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode, limit, parents }) })
      return { reset: payload.reset, revision: payload.revision, groups: (payload.children || []).map((group: any) => ({ parentSessionId: group.parentSessionId, items: group.sessions, nextCursor: group.nextCursor, total: group.total })) } } }), [mode])

  const replayOwnedWindows = useCallback(async (rootTarget: number, branchTargets: Map<string, number>) => trackHttpRowsRequest(rowStoreRef.current, async startEpoch => {
    if (!mountedRef.current) return false
    const ownerEpoch = ownerEpochRef.current; const generation = ++windowGenerationRef.current
    let roots, groups, branches
    try {
      roots = await collectRoots(rootTarget)
      groups = await collectGroups(roots.groups)
      branches = await collectBranches(branchTargets)
    }
    catch (error) {
      if (!isCurrentOwner(ownerEpoch) || generation !== windowGenerationRef.current) return false
      const message = error instanceof Error ? error.message : String(error || 'Failed to load child sessions')
      setBranchLoadStates(currentStates => {
        const next = new Map(currentStates)
        for (const [branch, loadState] of currentStates) if (loadState.status === 'loading' && branchTargetsRef.current.has(branch) && !continuations.current.has(branch)) next.set(branch, { status: 'error', message })
        return next
      })
      // A failed refresh keeps a loaded list as it is; only a list still waiting for its first window fails.
      if (stateRef.current.rootLoad.status !== 'ready') { const failed = { ...stateRef.current, rootLoad: LIST_FAILED }; stateRef.current = failed; setState(failed) }
      throw error
    }
    if (!isCurrentOwner(ownerEpoch) || generation !== windowGenerationRef.current) return false
    const current = stateRef.current; const next: CacheState = { ...current, rootIds: roots.rootIds, rootCursor: roots.rootCursor, rootTarget,
      childPages: new Map(roots.childPages), previewParents: new Set(roots.previewParents), ownedBranches: new Map(branchTargets), forcedChildren: roots.forcedChildren,
      descendantBusy: new Map(current.descendantBusy), descendantRunning: new Map(current.descendantRunning), rows: new Map(), groups: roots.groups, groupPages: groups.pages, rootGroups: roots.rootGroups, questionIds: roots.questionIds, rootLoad: LIST_READY }
    const rows = [...roots.rows, ...groups.rows]
    for (const [parent, preview] of groups.previews) { next.previewParents.add(parent); next.childPages.set(parent, { parentSessionId: parent, ids: preview.sessions.map(row => row.id), total: preview.total, nextCursor: null }); rows.push(...preview.sessions) }
    for (const [parent, replay] of branches) { next.childPages.set(parent, { parentSessionId: parent, ids: replay.items.map(row => row.id), total: replay.total, nextCursor: replay.nextCursor }); rows.push(...replay.items) }
    // An older structural read must not shrink a branch grown while it was in flight.
    // A refresh that actually read the new target can settle the click itself.
    for (const [id, target] of branchTargetsRef.current) {
      if (branchTargets.get(id) === target) {
        continuations.current.delete(id)
        continue
      }
      next.ownedBranches.set(id, target)
      const page = current.childPages.get(id)
      if (page) next.childPages.set(id, page)
    }
    // Keep only expanded branches of rows that are still shown. A row can also be shown by its
    // parent's preview, or above the list while it waits for an answer; dropping its branch would
    // make the list ask for it again after every refresh.
    const reachable = new Set([...roots.rootIds, ...roots.questionIds, ...Object.keys(roots.rootGroups), ...[...groups.pages.values()].flatMap(page => page.ids)]); for (const [parent, children] of Object.entries(roots.forcedChildren)) { reachable.add(parent); children.forEach(id => reachable.add(id)) }
    let changed = true; while (changed) { changed = false; for (const [parent, page] of next.childPages) if (reachable.has(parent)) for (const id of page.ids) if (!reachable.has(id)) { reachable.add(id); changed = true } }
    for (const parent of [...next.ownedBranches.keys()]) if (!reachable.has(parent)) { next.ownedBranches.delete(parent); continuations.current.delete(parent); if (!next.previewParents.has(parent)) next.childPages.delete(parent) }
    branchTargetsRef.current = new Map(next.ownedBranches)
    publish(next, rows, startEpoch); void loadBadges(badgeIds(next))
    setBranchLoadStates(currentStates => {
      const remaining = new Map(currentStates); let changedState = false
      for (const parent of next.ownedBranches.keys()) if (branchTargets.get(parent) === next.ownedBranches.get(parent)) changedState = remaining.delete(parent) || changedState
      for (const parent of remaining.keys()) if (!branchTargetsRef.current.has(parent)) { remaining.delete(parent); changedState = true }
      return changedState ? remaining : currentStates
    })
    return true
  }), [collectRoots, collectGroups, collectBranches, publish, isCurrentOwner])

  // Opened Sessions too: a Chat shows how many of its descendants run, listed or not.
  const badgeIds = (state: CacheState) => [...structuralIds(state), ...exactIdsRef.current.map(id => rowStoreRef.current.rows.has(id) ? id : [...rowStoreRef.current.rows.values()].find(row => row.aliases?.includes(id))?.id ?? id)]
  const loadBadges = useCallback(async (ids: string[]) => {
    if (!mountedRef.current) return
    const ownerEpoch = ownerEpochRef.current; const requested = dedupe(ids); const generation = ++badgeGenerationRef.current; const counts = new Map<string, number>(), running = new Map<string, number>()
    try { for (const batch of chunkBoundedIds(requested, 100)) { const payload = await fetchJson('/session-list/descendant-activity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: batch }) }); for (const item of payload.results || []) { counts.set(item.sessionId, Number(item.busy || 0)); running.set(item.sessionId, Number(item.running || 0)) } } }
    catch (error) { reportErrorIfCurrent('Failed bounded Session descendant activity', error, ownerEpoch, generation, badgeGenerationRef); return }
    if (!isCurrentOwner(ownerEpoch) || generation !== badgeGenerationRef.current) return; const next = { ...stateRef.current, descendantBusy: counts, descendantRunning: running }; stateRef.current = next; setState(next)
  }, [isCurrentOwner, reportErrorIfCurrent])

  const loadExact = useCallback(async () => trackHttpRowsRequest(rowStoreRef.current, async startEpoch => { if (!mountedRef.current) return false; const ownerEpoch = ownerEpochRef.current; const generation = ++exactGenerationRef.current; const rows: Session[] = []; const missing: string[] = []
    const known = captureExactAliasKeys(rowStoreRef.current, exactIds)
    // Exact rows outside a loaded group window are shown in the group the server assigns.
    let exactGroups: Record<string, string> = {}
    for (const batch of chunkBoundedIds(exactIds, 100)) { const payload = await fetchJson('/session-list/by-id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: batch, includePaths: false, ...(grouping !== 'none' ? { group: grouping, mode } : {}) }) }); for (const item of payload.results || []) item.session ? rows.push(item.session) : missing.push(item.requestedId); exactGroups = { ...exactGroups, ...(payload.presentationGroups || {}) } }
    if (!isCurrentOwner(ownerEpoch) || generation !== exactGenerationRef.current) return false; mergeHttpRows(rowStoreRef.current, rows, startEpoch)
    for (const requested of missing) applyExactMissTombstone(rowStoreRef.current, requested, known.get(requested), startEpoch)
    dispatchSessionIdleDeleted(missing)
    const next = { ...stateRef.current, rows: new Map(), exactGroups, missingExactIds: missing }; pruneEpochRows(rowStoreRef.current, ownedKeepIds(next, exactIds)); next.rows = new Map(rowStoreRef.current.rows); stateRef.current = next; setState(next); return true
  }), [exactIds.join('\0'), grouping, mode, isCurrentOwner])

  const loadSearch = useCallback(async (value: string) => trackHttpRowsRequest(rowStoreRef.current, async startEpoch => { if (!mountedRef.current) return false; const ownerEpoch = ownerEpochRef.current; const generation = ++searchGenerationRef.current
    let payload: any
    try { payload = await fetchJson(`/session-list/search?${new URLSearchParams({ q: value, limit: '100' })}`) }
    // A failed refresh of a loaded query keeps its results, like the root window.
    catch (error) { const settled = stateRef.current.searchLoad; if (isCurrentOwner(ownerEpoch) && generation === searchGenerationRef.current && !(settled?.query === value && settled.state.status === 'ready')) { const failed = { ...stateRef.current, searchLoad: { query: value, state: LIST_FAILED } }; stateRef.current = failed; setState(failed) } throw error }
    if (!isCurrentOwner(ownerEpoch) || generation !== searchGenerationRef.current) return false
    const next = { ...stateRef.current, searchIds: (payload.sessions || []).map((row: Session) => row.id), rows: new Map(), searchLoad: { query: value, state: LIST_READY } }; publish(next, payload.sessions || [], startEpoch); return true
  }), [publish, isCurrentOwner])
  const loadSummary = useCallback(async () => { if (!options.includeGlobalSummary) return true; if (!mountedRef.current) return false; const ownerEpoch = ownerEpochRef.current; const generation = ++summaryGenerationRef.current; const payload = await fetchJson('/session-list/architecture?limit=1&childLimit=1'); if (!isCurrentOwner(ownerEpoch) || generation !== summaryGenerationRef.current) return false; const summary = payload.summary || {}; setGlobalSummary({ total: Number(summary.total || 0), busy: Number(summary.busy || 0) }); return true }, [options.includeGlobalSummary, isCurrentOwner])

  const refresh = useCallback(async () => {
    const ownerEpoch = ownerEpochRef.current; const current = stateRef.current
    let replayed: boolean
    try { replayed = await replayOwnedWindows(current.rootTarget, new Map(branchTargetsRef.current)) }
    catch (error) { if (!isCurrentOwner(ownerEpoch)) return; throw error }
    if (!replayed || !isCurrentOwner(ownerEpoch)) return
    let exactCurrent: boolean
    try { exactCurrent = await loadExact() } catch (error) { if (!isCurrentOwner(ownerEpoch)) return; throw error }
    if (!exactCurrent || !isCurrentOwner(ownerEpoch)) return
    let summaryCurrent: boolean
    try { summaryCurrent = await loadSummary() } catch (error) { if (!isCurrentOwner(ownerEpoch)) return; throw error }
    if (!summaryCurrent || !isCurrentOwner(ownerEpoch)) return
    if (queryRef.current.trim()) { let searchCurrent: boolean
      try { searchCurrent = await loadSearch(queryRef.current.trim()) } catch (error) { if (!isCurrentOwner(ownerEpoch)) return; throw error }
      if (!searchCurrent || !isCurrentOwner(ownerEpoch)) return }
  }, [replayOwnedWindows, loadExact, loadSummary, loadSearch, isCurrentOwner])
  refreshRef.current = refresh
  const invalidate = useCallback(() => { if (!mountedRef.current) return; const next = { ...stateRef.current, invalidationVersion: stateRef.current.invalidationVersion + 1 }; stateRef.current = next; setState(next); schedulerRef.current?.requestRefresh() }, [])
  useEffect(() => { const scheduler = createSessionListRefreshScheduler(() => refreshRef.current()); schedulerRef.current = scheduler; return () => { scheduler.dispose(); if (schedulerRef.current === scheduler) schedulerRef.current = null } }, [])
  useEffect(() => { const ownerEpoch = ownerEpochRef.current; const replay = replayOwnedWindows(stateRef.current.rootTarget, new Map(branchTargetsRef.current)); const generation = windowGenerationRef.current
    void replay.catch(error => reportErrorIfCurrent('Failed bounded Session bootstrap', error, ownerEpoch, generation, windowGenerationRef)) }, [replayOwnedWindows, reportErrorIfCurrent])
  useEffect(() => { const ownerEpoch = ownerEpochRef.current; const summary = loadSummary(); const generation = summaryGenerationRef.current
    void summary.catch(error => reportErrorIfCurrent('Failed bounded Session summary', error, ownerEpoch, generation, summaryGenerationRef)) }, [loadSummary, reportErrorIfCurrent])
  useEffect(() => { const ownerEpoch = ownerEpochRef.current; const exact = loadExact(); const generation = exactGenerationRef.current
    void exact.then(loaded => { if (loaded) void loadBadges(badgeIds(stateRef.current)) }, () => {})
    void exact.catch(error => reportErrorIfCurrent('Failed bounded Session exact context', error, ownerEpoch, generation, exactGenerationRef)) }, [loadExact, reportErrorIfCurrent])

  const setMode = useCallback((nextMode: SessionListOrderMode) => { if (nextMode === mode) return; setModeState(nextMode); branchTargetsRef.current = new Map(); continuations.current.clear(); ++windowGenerationRef.current; ++branchLoadGenerationRef.current; setBranchLoadStates(new Map()); const next = clearRootView(stateRef.current, rootLimit); resetGroupIntent(); stateRef.current = next; setState(next) }, [mode, rootLimit, resetGroupIntent])
  const setGrouping = useCallback((nextGrouping: SessionListGrouping) => { if (nextGrouping === grouping || !options.groupable) return; setGroupingState(nextGrouping); resetGroupIntent(); branchTargetsRef.current = new Map(); continuations.current.clear(); ++windowGenerationRef.current; ++branchLoadGenerationRef.current; setBranchLoadStates(new Map()); const next = { ...clearRootView(stateRef.current, rootLimit), exactGroups: {} }; stateRef.current = next; setState(next) }, [grouping, rootLimit, options.groupable, resetGroupIntent])
  const replayGroups = useCallback(() => { const ownerEpoch = ownerEpochRef.current; const replay = replayOwnedWindows(stateRef.current.rootTarget, new Map(branchTargetsRef.current)); const generation = windowGenerationRef.current
    void replay.catch(error => reportErrorIfCurrent('Failed bounded Session group replay', error, ownerEpoch, generation, windowGenerationRef)) }, [replayOwnedWindows, reportErrorIfCurrent])
  // Opening by hand shows at least three members, like a branch; an explicit count is kept.
  const expandGroup = useCallback((key: string) => { const target = branchExpansionTarget(groupTargetsRef.current.get(key), OPENED_BRANCH_WINDOW); if (target !== null) groupTargetsRef.current = new Map(groupTargetsRef.current).set(key, target)
    setGroupDisclosure(new Map(groupDisclosureRef.current).set(key, 'expanded')); replayGroups() }, [replayGroups, setGroupDisclosure])
  // Collapsing discards the group's count, as it does a branch's target.
  const collapseGroup = useCallback((key: string) => { const targets = new Map(groupTargetsRef.current); targets.delete(key); groupTargetsRef.current = targets
    setGroupDisclosure(new Map(groupDisclosureRef.current).set(key, 'collapsed')); replayGroups() }, [replayGroups, setGroupDisclosure])
  const revealGroup = useCallback((key: string) => { if (groupDisclosureRef.current.get(key) !== 'collapsed') return; const next = new Map(groupDisclosureRef.current); next.delete(key); setGroupDisclosure(next); replayGroups() }, [replayGroups, setGroupDisclosure])
  // An initial window grows from the rows it loaded.
  const loadMoreGroup = useCallback((key: string) => { const loaded = stateRef.current.groupPages.get(key)?.ids.length || 0; groupTargetsRef.current = new Map(groupTargetsRef.current).set(key, branchCountBase(groupTargetsRef.current.get(key), loaded) + GROUP_PAGE_STEP); replayGroups() }, [replayGroups])
  const setQuery = useCallback((nextQuery: string) => {
    const cleared = !!queryRef.current.trim() && !nextQuery.trim()
    if (nextQuery !== queryRef.current) { branchTargetsRef.current = new Map(); continuations.current.clear(); resetGroupIntent(); ++windowGenerationRef.current; ++branchLoadGenerationRef.current; setBranchLoadStates(new Map()); const next = clearBranchOwnership(stateRef.current); stateRef.current = next; setState(next) }
    setQueryState(nextQuery)
    if (cleared) { const ownerEpoch = ownerEpochRef.current; const replay = replayOwnedWindows(stateRef.current.rootTarget, new Map()); const generation = windowGenerationRef.current
      void replay.catch(error => reportErrorIfCurrent('Failed bounded Session search reset', error, ownerEpoch, generation, windowGenerationRef)) }
  }, [replayOwnedWindows, reportErrorIfCurrent, resetGroupIntent])
  useEffect(() => { const value = query.trim(); ++searchGenerationRef.current; if (!value) { const next = { ...stateRef.current, searchIds: null, searchLoad: null, rows: new Map() }; pruneEpochRows(rowStoreRef.current, ownedKeepIds(next, exactIds)); next.rows = new Map(rowStoreRef.current.rows); stateRef.current = next; setState(next); return }
    const timer = window.setTimeout(() => { const ownerEpoch = ownerEpochRef.current; const search = loadSearch(value); const generation = searchGenerationRef.current
      void search.catch(error => reportErrorIfCurrent('Failed bounded Session search', error, ownerEpoch, generation, searchGenerationRef)) }, 150); return () => window.clearTimeout(timer) }, [query, loadSearch, exactIds.join('\0'), reportErrorIfCurrent])

  const replayBranchIntent = useCallback(async (ids: string[], targets: Map<string, number>) => {
    const requested = dedupe(ids); if (!requested.length) return
    const ownerEpoch = ownerEpochRef.current; const generation = ++branchLoadGenerationRef.current
    setBranchLoadStates(currentStates => { const next = new Map(currentStates); for (const id of requested) next.set(id, { status: 'loading' }); return next })
    try { await replayOwnedWindows(stateRef.current.rootTarget, targets) }
    catch (error) {
      if (!isCurrentOwner(ownerEpoch) || generation !== branchLoadGenerationRef.current) return
      const message = error instanceof Error ? error.message : String(error || 'Failed to load child sessions')
      setBranchLoadStates(currentStates => {
        const next = new Map(currentStates)
        for (const id of targets.keys()) if (branchTargetsRef.current.has(id) && !continuations.current.has(id) && (requested.includes(id) || currentStates.get(id)?.status === 'loading')) next.set(id, { status: 'error', message })
        return next
      })
      console.error('Failed bounded Session branch replay', error)
    }
  }, [replayOwnedWindows, isCurrentOwner])
  // Automatic expansion (the current Session's path) takes the initial window as it is. Expansion by
  // hand asks for at least three children, and upgrades an initial window that is already owned,
  // since an empty one renders collapsed.
  const acquireBranches = useCallback(async (ids: string[], opened: boolean) => {
    const current = stateRef.current; const targets = new Map(branchTargetsRef.current); const acquired: string[] = []
    for (const id of dedupe(ids.filter(Boolean))) {
      const target = branchExpansionTarget(targets.get(id), initialBranchTarget(current.childPages.get(id)?.ids.length || 0, opened))
      if (target === null) continue
      const knownTotal = current.childPages.get(id)?.total ?? current.rows.get(id)?.childTotal
      // Opened after a drop, a branch has children that this list hasn't heard of yet.
      if (knownTotal === 0 && !opened) continue
      targets.set(id, target); acquired.push(id)
    }
    if (!acquired.length) return
    branchTargetsRef.current = targets; await replayBranchIntent(acquired, targets)
  }, [initialBranchTarget, replayBranchIntent])
  const expandBranches = useCallback(async (ids: string[]) => acquireBranches(ids, false), [acquireBranches])
  const expandBranch = useCallback(async (id: string) => acquireBranches([id], true), [acquireBranches])
  const growBranch = useCallback(async (id: string, target: number) => {
    if (continuations.current.has(id)) return
    const owner = ownerEpochRef.current
    const token = Symbol()
    continuations.current.set(id, token)
    branchTargetsRef.current = new Map(branchTargetsRef.current).set(id, target)
    setBranchLoadStates(states => new Map(states).set(id, { status: 'loading' }))
    await trackHttpRowsRequest(rowStoreRef.current, async startEpoch => {
      try {
        const page = (await collectBranches(new Map([[id, target]]))).get(id)!
        if (!isCurrentOwner(owner) || continuations.current.get(id) !== token) return
        const current = stateRef.current
        const childPages = new Map(current.childPages).set(id, {
          parentSessionId: id, ids: page.items.map(row => row.id), total: page.total, nextCursor: page.nextCursor,
        })
        const next = { ...current, childPages, ownedBranches: new Map(current.ownedBranches).set(id, target) }
        publish(next, page.items, startEpoch)
        void loadBadges(badgeIds(next))
        setBranchLoadStates(states => { const next = new Map(states); next.delete(id); return next })
      } catch (error) {
        if (!isCurrentOwner(owner) || continuations.current.get(id) !== token) return
        setBranchLoadStates(states => new Map(states).set(id, { status: 'error', message: String(error) }))
      } finally {
        if (continuations.current.get(id) === token) continuations.current.delete(id)
      }
    })
  }, [collectBranches, isCurrentOwner, publish, loadBadges])
  const loadMoreChildren = useCallback(async (id: string) => {
    const loaded = stateRef.current.childPages.get(id)?.ids.length ?? 0
    await growBranch(id, branchCountBase(branchTargetsRef.current.get(id), loaded) + 10)
  }, [growBranch])
  const retryBranch = useCallback(async (id: string) => {
    const target = branchTargetsRef.current.get(id)
    if (target && target > 0 && stateRef.current.childPages.has(id)) return growBranch(id, target)
    const current = stateRef.current; const targets = new Map(branchTargetsRef.current)
    if (!targets.has(id)) targets.set(id, initialBranchTarget(current.childPages.get(id)?.ids.length || 0))
    branchTargetsRef.current = targets; await replayBranchIntent([id], targets)
  }, [initialBranchTarget, replayBranchIntent, growBranch])
  const collapseBranch = useCallback((id: string) => { const current = stateRef.current; const remove = new Set([id]); let changed = true; while (changed) { changed = false; for (const [parent, page] of current.childPages) if (remove.has(parent)) for (const child of page.ids) if (!remove.has(child)) { remove.add(child); changed = true } }
    changed = true; while (changed) { changed = false; for (const [parent, children] of Object.entries(current.forcedChildren)) if (remove.has(parent)) for (const child of children) if (!remove.has(child)) { remove.add(child); changed = true } }
    const targets = new Map(branchTargetsRef.current); for (const branch of remove) { targets.delete(branch); continuations.current.delete(branch) } branchTargetsRef.current = targets; ++branchLoadGenerationRef.current
    setBranchLoadStates(currentStates => { const next = new Map(currentStates); let changedState = false; for (const branch of remove) changedState = next.delete(branch) || changedState; return changedState ? next : currentStates })
    const ownerEpoch = ownerEpochRef.current; const replay = replayOwnedWindows(current.rootTarget, targets); const generation = windowGenerationRef.current
    void replay.catch(error => {
      if (!isCurrentOwner(ownerEpoch) || generation !== windowGenerationRef.current) return
      const message = error instanceof Error ? error.message : String(error || 'Failed to load child sessions')
      setBranchLoadStates(currentStates => { const next = new Map(currentStates); for (const [branch, loadState] of currentStates) if (loadState.status === 'loading' && branchTargetsRef.current.has(branch) && !continuations.current.has(branch)) next.set(branch, { status: 'error', message }); return next })
      console.error('Failed bounded Session collapse replay', error)
    }) }, [replayOwnedWindows, isCurrentOwner])
  const loadMoreRoots = useCallback(async () => {
    // A refresh can supersede this request. Give it the requested window immediately;
    // pressing the same continuation again before it loads still asks for the same page.
    const current = stateRef.current
    const next = { ...current, rootTarget: Math.max(current.rootTarget, current.rootIds.length + 50) }
    stateRef.current = next
    setState(next)
    await replayOwnedWindows(next.rootTarget, new Map(branchTargetsRef.current))
  }, [replayOwnedWindows])
  // An initial window grows from the rows it loaded.


  const subscriptionIds = useMemo(() => dedupe([...exactIds, ...(state.searchIds || []), ...structuralIds(state)]), [exactIds.join('\0'), (state.searchIds || []).join('\0'), structuralIds(state).join('\0')])
  useEffect(() => {
    if (options.connectStream === false) return
    let legacyPending = false; let legacyTimer: number | null = null
    const handleInvalidation = (data: any) => {
      const identity = data.eventId !== undefined ? `${data.eventId}:${data.presentationRevision ?? ''}` : null
      if (identity) { if (invalidationIdentityRef.current === identity) return; invalidationIdentityRef.current = identity }
      else { if (legacyPending) return; legacyPending = true; legacyTimer = window.setTimeout(() => { legacyPending = false }, 50) }
      invalidate()
    }
    const unsubscribe = webUiRealtime.subscribeSessionList(subscriptionIds, {
      onOpen: socketGeneration => {
        if (lastResyncedSocketGenerationRef.current === socketGeneration) return
        lastResyncedSocketGenerationRef.current = socketGeneration
        requestSessionListStreamOpenResync(schedulerRef.current)
      },
      onMessage: data => { if (data.type === 'session-list-delta') { const deletedIds = Array.isArray(data.deletedIds) ? data.deletedIds.filter((value: unknown): value is string => typeof value === 'string') : []; const rows = preserveKnownSequenceMessageCounts(rowStoreRef.current.rows, preserveKnownChildTotals(rowStoreRef.current.rows, data.sessions || [])); mergeDeltaRows(rowStoreRef.current, rows, deletedIds); dispatchSessionIdleDeleted(deletedIds); const next = { ...stateRef.current, rows: new Map(rowStoreRef.current.rows) }; stateRef.current = next; setState(next) } if (data.type === 'sessions-updated' || data.type === 'session-list-invalidated') handleInvalidation(data) },
    })
    return () => { unsubscribe(); if (legacyTimer !== null) window.clearTimeout(legacyTimer) }
  }, [subscriptionIds.join('\0'), options.connectStream, invalidate])

  // Retry of a failed first load or search; the next settled request decides the state again.
  const retryLoad = useCallback(() => {
    const ownerEpoch = ownerEpochRef.current; const value = queryRef.current.trim()
    if (value) { const next = { ...stateRef.current, searchLoad: null }; stateRef.current = next; setState(next); const search = loadSearch(value); const generation = searchGenerationRef.current
      void search.catch(error => reportErrorIfCurrent('Failed bounded Session search retry', error, ownerEpoch, generation, searchGenerationRef)); return }
    const next = { ...stateRef.current, rootLoad: LIST_LOADING }; stateRef.current = next; setState(next)
    const replay = replayOwnedWindows(next.rootTarget, new Map(branchTargetsRef.current)); const generation = windowGenerationRef.current
    void replay.catch(error => reportErrorIfCurrent('Failed bounded Session retry', error, ownerEpoch, generation, windowGenerationRef))
  }, [loadSearch, replayOwnedWindows, reportErrorIfCurrent])

  // Rows belong to the current view: the root window of this mode and grouping, or this query's results.
  // Until it has loaded, exact rows alone would read as the whole list.
  const trimmedQuery = query.trim()
  const loadState = trimmedQuery ? (state.searchLoad?.query === trimmedQuery ? state.searchLoad.state : LIST_LOADING) : state.rootLoad
  const visibleIds = loadState.status !== 'ready' ? [] : dedupe(trimmedQuery ? state.searchIds || [] : structuralIds(state))
  const groupView = useMemo<BoundedSessionGroupView>(() => ({ grouping, groups: state.groups, pages: state.groupPages, presentationGroups: { ...state.exactGroups, ...state.rootGroups }, disclosure: groupDisclosure, setGrouping, expandGroup, collapseGroup, revealGroup, loadMoreGroup }),
    [grouping, state.groups, state.groupPages, state.exactGroups, state.rootGroups, groupDisclosure, setGrouping, expandGroup, collapseGroup, revealGroup, loadMoreGroup])
  // Rows change only with their Map, so what depends on the known Sessions isn't computed for every render.
  const knownSessions = useMemo(() => [...state.rows.values()], [state.rows])
  return { missingExactIds: state.missingExactIds, sessions: visibleIds.map(id => state.rows.get(id)).filter((row): row is Session => !!row), knownSessions, mode, query, groupView,
    hasMoreRoots: !query.trim() && !!state.rootCursor, childPages: query.trim() ? new Map() : state.childPages, branchLoadStates: query.trim() ? new Map() : branchLoadStates, descendantBusy: state.descendantBusy, descendantRunning: state.descendantRunning,
    invalidationVersion: state.invalidationVersion, setMode, setQuery, loadMoreRoots, loadMoreChildren, expandBranch, expandBranches, retryBranch, collapseBranch, refresh, invalidate, globalSummary, loadState, retryLoad }
}
