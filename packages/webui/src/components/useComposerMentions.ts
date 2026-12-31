// State and requests of the composer's @ menu (docs/code-index/units/webui-composer-mentions.md).
// Every source fails on its own: a Session search, the Node directory or a folder that doesn't
// answer only leaves its own rows out, and typing never waits for one.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { API_BASE_PATH } from '../config'
import {
  filterEntries, holdsWords, isDriveList, mayBeName, parentMentionDirectory, parseDirectoryEntries, parseMentionQuery, referencePath,
  relativeMentionPath, resolveMentionDirectory, shownPath, type DirectoryEntry, type MentionQuery, type MentionTrigger,
} from '../composerMentions'
import { readRecentMentions, readRecentSessions, readSessionsById, recentFirst, recordRecentMention, searchSessions } from '../globalSearch'
import { useI18n } from '../i18n/react'
import { isMember } from '../memberAccess'
import type { MessageReference, ReferenceIcon } from '../messageReference'
import { filterNodeLaunchTargets, orderNodeRows } from '../nodeLaunch'
import { getNodeTargetAvailability } from '../nodeTargets'
import { sessionDisplayTitle } from '../sessionTitle'
import { refreshNodeDirectory, useNodeDirectoryState } from '../useNodeDirectory'
import type { ModelOption } from './ModelPicker'
import type { Session } from './SessionListCore'

export type MentionGroup = 'sessions' | 'nodes' | 'models' | 'files'
export type MentionRow = {
  key: string
  group: MentionGroup
  icon: ReferenceIcon
  label: string
  detail?: string
  /** Why the row can't be browsed, such as Offline. */
  status?: string
  /** Leads further in rather than ending the mention. */
  opens?: boolean
  action: { reference: MessageReference; shown?: string } | { query: string }
}

/** Where `@/`, `@~/` and `@./` look: the Session's own Node and working directory, null when it has not set one. */
export type MentionFiles = { node: string; cwd: string | null }

const EMPTY_ROWS = 4, SEARCH_ROWS = 5, ENTRY_ROWS = 50, SEARCHED_SESSIONS = 20
const SEARCH_DELAY_MS = 150, FOLDER_TIMEOUT_MS = 15_000
const HOME = '~'
const spaced = (text: string) => /\s/.test(text)

/** The Sessions found for a text. `all`: no other Session matches it. */
type Found = { text: string; sessions: Session[]; all: boolean }
/** Whether an answer also covers a longer text: it named every match, and only their names are left to compare. */
const covers = (found: Found | null, text: string) => !!found?.text && found.all && text.startsWith(found.text) && (spaced(text) || !found.sessions.length)

type Listing = { status: 'loading' } | { status: 'ready'; path: string; entries: DirectoryEntry[] } | { status: 'error'; code: string; message: string }

/** Home directories Nodes have named, for this page. */
const homes = new Map<string, string>()

async function readFolder(node: string, path: string, memberSession: string | null, signal: AbortSignal): Promise<{ path: string; entries: DirectoryEntry[] }> {
  const params = new URLSearchParams({ nodeId: node, path, ...(memberSession ? { sessionId: memberSession } : {}) })
  const response = await fetch(`${API_BASE_PATH}/vscode-web/fs/read-directory?${params}`, { credentials: 'same-origin', signal })
  const payload = await response.json().catch(() => null)
  if (!response.ok) throw Object.assign(new Error(typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`), { code: String(payload?.code ?? '') })
  return { path: typeof payload?.path === 'string' ? payload.path : path, entries: parseDirectoryEntries(payload) }
}

/** The Node's default directory, for a Session without its own; undefined until the answer is there. */
function useDefaultCwd(sessionId: string, node: string | null, wanted: boolean): string | null | undefined {
  const [answer, setAnswer] = useState<{ key: string; cwd: string | null }>()
  const key = `${sessionId}\n${node}`
  useEffect(() => {
    if (!wanted) return
    const controller = new AbortController()
    void fetch(`${API_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/default-cwd`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(FOLDER_TIMEOUT_MS)]) })
      .then(async response => {
        const data = response.ok ? await response.json() : null
        return data?.nodeId === node && typeof data.cwd === 'string' ? data.cwd as string : null
      })
      .catch(() => null)
      .then(cwd => { if (!controller.signal.aborted) setAnswer({ key, cwd }) })
    return () => controller.abort()
  }, [key, node, sessionId, wanted])
  return answer?.key === key ? answer.cwd : undefined
}

export function useComposerMentions({ mention, enabled, sessionId, simple, models, files: place, onQuery, onPick }: {
  mention: MentionTrigger | null
  enabled: boolean
  sessionId: string
  /** Simple mode names no Nodes, models or files. */
  simple: boolean
  models: readonly ModelOption[]
  files: MentionFiles | null
  onQuery: (query: string) => void
  onPick: (reference: MessageReference, shown?: string) => void
}) {
  const { t } = useI18n()
  const member = isMember()
  const [dismissed, setDismissed] = useState<number | null>(null)
  const active = enabled && mention && mention.from !== dismissed ? mention : null
  const started = active !== null
  const [listings, setListings] = useState<ReadonlyMap<string, Listing>>(new Map())
  const [found, setFound] = useState<Found | null>(null)
  // What belongs to one @ goes with it, in the render that closes it. An effect would come too late:
  // keys render first, and the next @ would take the old answers for its own and not ask again.
  if (dismissed !== null && mention?.from !== dismissed) setDismissed(null)
  if (!started && listings.size) setListings(new Map())
  if (!started && found) setFound(null)

  // A member's `node-access` already answers with the directory it opens.
  const asksCwd = !!place && !place.cwd && !member && !simple
  const defaultCwd = useDefaultCwd(sessionId, place?.node ?? null, started && asksCwd)
  const files = useMemo(() => place && { node: place.node, cwd: place.cwd ?? defaultCwd ?? null }, [place?.node, place?.cwd, defaultCwd])
  const cwdPending = asksCwd && defaultCwd === undefined

  const offersNodes = !simple && !member
  const directory = useNodeDirectoryState(state => state.nodes)
  const nodes = useMemo(() => offersNodes ? directory : [], [directory, offersNodes])
  useEffect(() => {
    if (!started || !offersNodes) return
    const controller = new AbortController()
    void refreshNodeDirectory(controller.signal, () => {})
    return () => controller.abort()
  }, [started, offersNodes])

  const cwdFolder = files?.cwd ? resolveMentionDirectory('./', null, files.cwd) : null
  const cwdListing = files && cwdFolder && 'path' in cwdFolder ? listings.get(`${files.node}\n${cwdFolder.path}`) : undefined
  const query = useMemo((): MentionQuery | null => {
    if (!active) return null
    const parsed = parseMentionQuery(active.query, id => nodes.some(node => node.id === id))
    if (simple) return parsed.mode === 'path' ? null : parsed
    const inside = parsed.mode === 'search' && cwdListing?.status === 'ready' ? relativeMentionPath(parsed.text, cwdListing.entries) : null
    if (parsed.mode === 'path' || !inside) return parsed
    // Node IDs and model keys hold slashes too: while one starts this way, both are offered.
    const typed = parsed.text.toLowerCase()
    return nodes.some(node => node.id.toLowerCase().startsWith(typed)) || models.some(option => option.key.toLowerCase().startsWith(typed))
      ? { ...parsed, inside } : { mode: 'path', node: null, prefix: '', ...inside, search: parsed.text }
  }, [active, cwdListing, models, nodes, simple])
  const search = query?.mode === 'search' ? query.text : query?.search ?? null

  // Sessions: recently opened ones, then the server's own ranking. Rows found for the text so far
  // stay while the next answer is under way, as long as they still match it. A sentence that goes on
  // after an @ asks at most until one answer covers it.
  const foundRef = useRef(found); foundRef.current = found
  useEffect(() => {
    if (search === null || covers(foundRef.current, search)) return
    // The space alone adds nothing to ask.
    if (/\s$/.test(search) && foundRef.current?.text && search.startsWith(foundRef.current.text)) return
    const controller = new AbortController()
    const settle = (sessions: Session[], all = false) => {
      if (controller.signal.aborted) return
      const others = sessions.filter(session => session.id !== sessionId && (!spaced(search) || holdsWords(sessionDisplayTitle(session), search)))
      // Names that hold the whole text rank first, so without one in this page there is none.
      setFound({ text: search, sessions: others, all: all || (spaced(search) && !/\s$/.test(search) && !others.length) })
    }
    const timer = window.setTimeout(() => {
      const read = search
        ? searchSessions(search, SEARCHED_SESSIONS, 0, controller.signal, { topics: simple }).then(page => settle(page.sessions.filter(session => {
          // A mention names a Session; running on a Node or model of that name isn't being called it.
          const field = page.matches[session.id]?.field
          return !field || field === 'name' || field === 'id' || field === 'alias' || field === 'agent'
        }), !page.hasMore))
        : readSessionsById(readRecentSessions().filter(id => id !== sessionId).slice(0, EMPTY_ROWS + 2), controller.signal).then(rows => settle(rows.filter(row => row !== null)))
      read.catch(() => settle([]))
    }, search ? SEARCH_DELAY_MS : 0)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [search, sessionId, simple])

  // Folders: one request at a time; what is no longer asked for is aborted.
  const path = query?.mode === 'path' ? query : null
  const folderNode = path ? path.node ?? files?.node ?? null : search && files ? files.node : null
  const home = folderNode ? homes.get(folderNode) ?? null : null
  const cwd = folderNode && folderNode === files?.node ? files.cwd : null
  const start = path ? resolveMentionDirectory(path.directory, home, cwd) : search && cwd ? resolveMentionDirectory(query?.mode === 'search' && query.inside ? query.inside.directory : './', home, cwd) : null
  const folder = start && ('path' in start ? start.path : start.needs === 'home' ? HOME : null)
  const target = folderNode ? nodes.find(node => node.id === folderNode) : undefined
  const blocked = target ? getNodeTargetAvailability(target, 'vscode-fs').reason ?? null : null
  const folderKey = folderNode && folder && !blocked ? `${folderNode}\n${folder}` : null
  const [attempt, setAttempt] = useState(0)
  const unread = !!folderKey && !listings.has(folderKey)
  useEffect(() => {
    if (!started || !unread || !folderKey || !folderNode || !folder) return
    const controller = new AbortController()
    let timedOut = false
    const timer = window.setTimeout(() => { timedOut = true; controller.abort() }, FOLDER_TIMEOUT_MS)
    const put = (listing: Listing, alias?: string) => setListings(current => new Map([...current, [folderKey, listing], ...(alias ? [[alias, listing] as const] : [])]))
    readFolder(folderNode, folder, member ? sessionId : null, controller.signal).then(result => {
      if (controller.signal.aborted) return
      if (folder === HOME) homes.set(folderNode, result.path)
      put({ status: 'ready', ...result }, `${folderNode}\n${result.path}`)
    }, error => {
      if (timedOut) put({ status: 'error', code: 'NodeTimeout', message: t('composer.mention.folderTimeout') })
      else if (!controller.signal.aborted) put({ status: 'error', code: error?.code ?? '', message: error instanceof Error ? error.message : String(error) })
    }).finally(() => window.clearTimeout(timer))
    return () => { window.clearTimeout(timer); if (!timedOut) controller.abort() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, folderKey, unread, attempt])
  const listing: Listing | null = !folderKey ? null : listings.get(folderKey) ?? { status: 'loading' }
  // A folder can be chosen once it is known to exist: its own listing or its parent's says so, or it
  // is the working directory. A sentence with a later `/` also reads as a path until then.
  const cut = folder?.lastIndexOf('/') ?? -1
  const parentListing = folder && cut >= 0 ? listings.get(`${folderNode}\n${folder.slice(0, cut) || '/'}`) : undefined
  const exists = listing?.status === 'ready' || path?.directory === './'
    || (parentListing?.status === 'ready' && parentListing.entries.some(entry => entry.directory && entry.name === folder!.slice(cut + 1)))

  const { rows, note, retry } = useMemo((): { rows: MentionRow[]; note: string | null; retry: boolean } => {
    if (!query) return { rows: [], note: null, retry: false }
    const entryRows = (entries: readonly DirectoryEntry[], base: string, node: string, prefix: string): MentionRow[] => entries.map(entry => {
      const full = `${base === '/' ? '' : base}/${entry.name}`
      return {
        key: `entry:${entry.name}`, group: 'files', icon: entry.directory ? 'directory' : 'file', label: entry.name, opens: entry.directory,
        action: entry.directory ? { query: `${prefix}${entry.name}/` } : { reference: { kind: 'path', node, path: referencePath(full, false) }, shown: `${node}:${shownPath(full, homes.get(node) ?? null)}` },
      }
    })

    const text = query.mode === 'path' ? query.search ?? '' : query.text
    const needle = text.toLowerCase(), limit = text ? SEARCH_ROWS : EMPTY_ROWS
    const current = found?.text === text
    // After a space only names that hold the whole text match, so an ordinary sentence closes the menu.
    const goesOn = spaced(text)
    const holds = (...names: Array<string | null | undefined>) => !goesOn || names.some(name => name && holdsWords(name, text))
    const sessions = !found ? [] : current ? found.sessions
      : text && found.text && text.startsWith(found.text) ? found.sessions.filter(session => `${session.displayName ?? ''}\n${session.id}`.toLowerCase().includes(needle)) : []
    const sessionRows = sessions.filter(session => holds(sessionDisplayTitle(session))).slice(0, limit).map((session): MentionRow => {
      const name = sessionDisplayTitle(session)
      return { key: `session:${session.id}`, group: 'sessions', icon: 'session', label: name, ...(name === session.id ? {} : { detail: session.id }), action: { reference: { kind: 'session', session: session.id, name } } }
    })
    const searching = !current && !covers(found, text)

    const pathRows = (query: Extract<MentionQuery, { mode: 'path' }>): { rows: MentionRow[]; note: string | null; retry: boolean } => {
      const node = folderNode
      if (!node) return { rows: [], note: null, retry: false }
      const rows: MentionRow[] = []
      const atStart = !query.filter && parentMentionDirectory(query.directory) === null
      if (query.node && atStart) rows.push({ key: 'node-only', group: 'files', icon: 'node', label: t('composer.mention.nodeOnly', { node }), action: { reference: { kind: 'node', node } } })
      const missing = listing?.status === 'error' && (listing.code === 'FileNotFound' || listing.code === 'FileNotADirectory')
      if (missing) return { rows, note: null, retry: false }
      const base = listing?.status === 'ready' ? listing.path : folder && folder !== HOME ? folder : null
      const known = listing?.status === 'ready' ? listing.entries : []
      if (base && exists && !query.filter && !isDriveList(base, known)) rows.push({
        key: 'folder', group: 'files', icon: 'directory', label: t('composer.mention.useFolder'), detail: shownPath(base, homes.get(node) ?? null),
        action: { reference: { kind: 'path', node, path: referencePath(base, true) }, shown: `${node}:${shownPath(base, homes.get(node) ?? null)}` },
      })
      if (listing?.status === 'ready') {
        const matching = filterEntries(known, query.filter)
        rows.push(...entryRows(matching.slice(0, ENTRY_ROWS), listing.path, node, query.prefix + query.directory))
        const more = matching.length - ENTRY_ROWS
        return { rows, note: more > 0 ? t('composer.mention.more', { count: more }) : null, retry: false }
      }
      if (blocked) return { rows, note: blocked, retry: false }
      if (!folder) return { rows, note: t(cwdPending ? 'composer.mention.folderLoading' : 'composer.mention.noWorkingFolder'), retry: false }
      if (listing?.status === 'error') {
        // A Node from before `~` could be asked for: say so and start from the root instead.
        if (folder === HOME && listing.code === 'InvalidPath') {
          rows.push({ key: 'root', group: 'files', icon: 'directory', label: '/', opens: true, action: { query: `${query.prefix}/` } })
          return { rows, note: t('composer.mention.homeUnknown', { node }), retry: false }
        }
        return { rows, note: listing.message, retry: true }
      }
      return { rows, note: t('composer.mention.folderLoading'), retry: false }
    }
    if (query.mode === 'path') {
      const found = pathRows(query)
      if (query.search === undefined) return found
      const rows = [...sessionRows, ...found.rows]
      return { ...found, rows, note: found.note ?? (!rows.length && !goesOn && searching ? t('composer.mention.searching') : null) }
    }

    const rows: MentionRow[] = sessionRows
    const recent = (group: 'nodes' | 'models') => text ? [] : readRecentMentions(group)
    for (const node of recentFirst(orderNodeRows(filterNodeLaunchTargets(nodes, text).filter(node => holds(node.id, node.displayName)), files?.node ?? null), node => node.id, recent('nodes')).slice(0, limit)) {
      const availability = getNodeTargetAvailability(node, 'vscode-fs')
      rows.push({
        key: `node:${node.id}`, group: 'nodes', icon: 'node', label: node.id, ...(node.displayName !== node.id ? { detail: node.displayName } : {}),
        ...(node.online ? {} : { status: t('common.offline') }), opens: availability.available,
        action: availability.available ? { query: `${node.id}:~/` } : { reference: { kind: 'node', node: node.id } },
      })
    }
    if (!simple) {
      const alias = (option: ModelOption) => option.isVirtual || option.providerType === 'alias' ? 0 : 1
      const matching = models.filter(option => `${option.key}\n${option.label}\n${option.modelId ?? ''}`.toLowerCase().includes(needle) && holds(option.key, option.label, option.modelId)).sort((left, right) => alias(left) - alias(right))
      for (const option of recentFirst(matching, option => option.key, recent('models')).slice(0, limit)) {
        rows.push({ key: `model:${option.key}`, group: 'models', icon: 'model', label: option.key, ...(option.label && option.label !== option.key ? { detail: option.label } : {}), action: { reference: { kind: 'model', model: option.key } } })
      }
      if (files && !text) {
        if (files.cwd) rows.push({ key: 'start:./', group: 'files', icon: 'directory', label: './', detail: shownPath(files.cwd, home), opens: true, action: { query: './' } })
        rows.push({ key: 'start:~/', group: 'files', icon: 'directory', label: '~/', detail: files.node, opens: true, action: { query: '~/' } })
      } else if (files && listing?.status === 'ready') {
        const { directory, filter } = query.inside ?? { directory: './', filter: text }
        const matching = filterEntries(listing.entries, filter)
        rows.push(...entryRows((goesOn ? matching.filter(entry => holdsWords(entry.name, filter)) : matching).slice(0, limit), listing.path, files.node, directory))
      }
    }
    if (rows.length || goesOn) return { rows, note: null, retry: false }
    if (searching) return { rows, note: t('composer.mention.searching'), retry: false }
    // Nothing is called this. Say where files are, once the working directory has answered too.
    const browsable = !simple && files && !blocked && !cwdPending && listing?.status !== 'loading'
    return { rows, note: text && browsable && mayBeName(text) ? t('composer.mention.noMatch') : null, retry: false }
  }, [blocked, cwdPending, exists, files, folder, folderNode, found, home, listing, models, nodes, query, simple, t])

  // The highlight belongs to one text. Search answers that arrive later add rows around it, so Enter
  // takes what was lit; the untyped menu starts at its first row.
  const [highlight, setHighlight] = useState<{ query: string; key: string } | null>(null)
  const text = active?.query ?? null
  const chosen = highlight && highlight.query === text ? rows.findIndex(row => row.key === highlight.key) : -1
  // A typed path leads to its folder first, wherever the Sessions of that name stand.
  const index = chosen >= 0 ? chosen : Math.max(0, path ? rows.findIndex(row => row.group === 'files') : 0)
  const firstKey = rows[index]?.key
  useEffect(() => {
    if (text && firstKey && chosen < 0) setHighlight({ query: text, key: firstKey })
  }, [chosen, firstKey, text])

  const open = !!active && !!query && (rows.length > 0 || note !== null)
  const choose = useCallback((row: MentionRow) => {
    if (row.group === 'nodes' || row.group === 'models') recordRecentMention(row.group, row.label)
    if ('query' in row.action) onQuery(row.action.query)
    else onPick(row.action.reference, row.action.shown)
  }, [onPick, onQuery])
  const parent = path && parentMentionDirectory(path.directory)
  const back = useCallback(() => {
    if (path) onQuery(parent ? path.prefix + parent : '')
  }, [onQuery, parent, path])
  const handleKeyDown = (event: KeyboardEvent): boolean => {
    if (!open || !active || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
    if (event.key === 'Escape') setDismissed(active.from)
    else if (!rows.length) return false
    else if (event.key === 'ArrowDown') setHighlight({ query: active.query, key: rows[(index + 1) % rows.length].key })
    else if (event.key === 'ArrowUp') setHighlight({ query: active.query, key: rows[(index + rows.length - 1) % rows.length].key })
    else if (event.key === 'Enter' || event.key === 'Tab') choose(rows[index])
    else return false
    event.preventDefault()
    return true
  }
  return {
    open, rows, index, note,
    /** The folder being browsed, as typed; null while searching. */
    location: path && folderNode ? `${path.node ?? folderNode}:${path.directory}` : null,
    back: path ? back : null,
    retry: retry && folderKey ? () => {
      setListings(current => { const next = new Map(current); next.delete(folderKey); return next })
      setAttempt(value => value + 1)
    } : null,
    choose, handleKeyDown,
    highlight: (row: MentionRow) => { if (active) setHighlight({ query: active.query, key: row.key }) },
  }
}
