// The browser's return from an external authorization: `<space>/#connection=<ticket>`. The inline
// startup step takes the ticket and restores the address before anything else reads the location,
// so routing, history and requests never see it. The ticket stays in this page's memory only.
const PREFIX = '#connection='
const GITHUB_PREFIX = '#github-connection='
export type ConnectionProvider = 'cloudflare' | 'github'
const STORAGE_KEY = 'foxwarm_connection_flow_v1'

/** What the tab remembers while it is away. Nothing here is a credential. */
export interface ConnectionFlow {
  /** The query and fragment to return to. */
  place: string
  /** The Agent whose conversation asked for the connection; preselected afterwards. */
  agent?: string
  /** The connection being reconnected. */
  replace?: string
  /** Simple mode's open topic, which its address doesn't name. */
  topic?: string
}
export type ConnectionArrival = Partial<ConnectionFlow> & { ticket: string; provider: ConnectionProvider }

// This tab's topic: the one to return to, then the open one. The remembered topic is shared with other tabs.
let flowTopic: string | undefined
export const connectionFlowTopic = () => flowTopic
export const setConnectionFlowTopic = (topic: string | undefined) => { flowTopic = topic }

export function rememberConnectionFlow(flow: Omit<ConnectionFlow, 'topic'>) {
  try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...flow, topic: flowTopic })) } catch { /* Without storage the return opens the default page. */ }
}

function takeConnectionFlow(): Partial<ConnectionFlow> {
  try {
    const flow = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '{}')
    sessionStorage.removeItem(STORAGE_KEY)
    return flow && typeof flow === 'object' ? flow : {}
  } catch { return {} }
}

/** Clears the fragment and puts the tab back where the flow started. */
export function takeConnectionArrival(): ConnectionArrival | undefined {
  const github = location.hash.startsWith(GITHUB_PREFIX)
  if (!github && !location.hash.startsWith(PREFIX)) return undefined
  const ticket = location.hash.slice(github ? GITHUB_PREFIX.length : PREFIX.length)
  const flow = takeConnectionFlow()
  const place = typeof flow.place === 'string' && /^([?#]|$)/.test(flow.place) ? flow.place : location.search
  history.replaceState(null, '', location.pathname + place)
  return { ...flow, ticket, provider: github ? 'github' : 'cloudflare' }
}
