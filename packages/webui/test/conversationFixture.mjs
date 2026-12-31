// Explicit display-row fixtures for the paged Conversation history routes.
// Shapes follow dotnet/Foxwarm/Channels/WebUi/ConversationHistory.cs; fixtures spell out
// Activity facts and detail messages themselves (no projected statistics in client code).

export function conversationKey(seq, partIndex, kind, ordinal = 0) {
  return `${seq}:${partIndex ?? 0}:${kind}:${ordinal}`
}

const rowMeta = (seq, timestamp) => ({ seq, timestamp })

/** A user input row carries its visible message whole. */
export function userRow(seq, timestamp, text) {
  return {
    key: conversationKey(seq, 0, 'user'), kind: 'user', seq, lastSeq: seq, literalUserText: true,
    message: { role: 'user', parts: [{ text }], __meta: rowMeta(seq, timestamp) },
  }
}

/** A visible model part: one part in `message`, with its source position in `partIndex`. */
const partRow = (kind, seq, timestamp, partIndex, part) => ({
  key: conversationKey(seq, partIndex, kind), kind, seq, lastSeq: seq, partIndex,
  message: { role: 'model', parts: [{ ...part }], __meta: rowMeta(seq, timestamp) },
})
export const textRow = (seq, timestamp, partIndex, part) => partRow('text', seq, timestamp, partIndex, part)
export const imageRow = (seq, timestamp, partIndex, part) => partRow('image', seq, timestamp, partIndex, part)
export const questionRow = (seq, timestamp, partIndex, part) => partRow('question', seq, timestamp, partIndex, part)

/** A collapsed Activity row; `activity` declares its server-computed facts explicitly. */
export function activityRow({ seq, lastSeq = seq, timestamp, partIndex = 0, role = 'model', activity }) {
  return {
    key: conversationKey(seq, partIndex, 'activity'), kind: 'activity', seq, lastSeq, partIndex, role, timestamp,
    activity: { requestFailed: false, called: 0, created: 0, sent: 0, received: 0, detailCount: 0, ...activity },
  }
}

export function previewMessage(seq, timestamp, partIndex, part) {
  return { partIndex, message: { role: 'model', parts: [{ ...part }], __meta: rowMeta(seq, timestamp) } }
}

export function detailMessage(seq, timestamp, role, parts) {
  return { role, parts, __meta: rowMeta(seq, timestamp) }
}

/** Explicit store: display rows in source order plus each Activity's detail messages by row key. */
export function createConversationStore(rows, { details = {}, version = 1, latestSeq } = {}) {
  const state = { rows: [], details: { ...details }, version, latestSeq: latestSeq ?? 0 }
  appendConversationRows(state, rows)
  return state
}

/** Append rows, marking `secondary` where a row follows another row of the same source sequence. */
export function appendConversationRows(state, rows) {
  for (const row of rows) {
    if (state.rows.at(-1)?.seq === row.seq) row.secondary = true
    state.rows.push(row)
    state.latestSeq = Math.max(state.latestSeq ?? 0, row.lastSeq ?? row.seq)
  }
  return state
}

/** Tail side read returned with an initial, around or refreshed Conversation page. */
export function conversationTail(session, controls = {}, extra = {}) {
  return {
    session, queueLength: session.queueLength ?? 0, queuedMessages: [], ...extra,
    controls: { isEmpty: false, turnIncomplete: false, latestUserInputAt: null, ...controls },
    confirmedIds: [],
  }
}

const changed = () => ({ error: 'Conversation changed.', status: 409 })
const detailKey = message => `${message.__meta?.seq}:0:detail:0`
const keyKinds = new Set(['activity', 'user', 'notice', 'text', 'image', 'question', 'communication', 'live', 'detail'])
/** Sequence of a key in the shape accepted by ConversationQuery.Position. */
function keyPosition(key) {
  const parts = String(key ?? '').split(':')
  if (parts.length !== 4 || !keyKinds.has(parts[2])) return null
  if (!/^[1-9][0-9]*$/.test(parts[0]) || !/^(0|[1-9][0-9]*)$/.test(parts[1]) || !/^(0|[1-9][0-9]*)$/.test(parts[3])) return null
  const seq = Number(parts[0])
  return Number.isSafeInteger(seq) ? seq : null
}
const encoder = new TextEncoder()
const jsonBytes = value => encoder.encode(JSON.stringify(value)).length
const parts = message => Array.isArray(message?.parts) ? message.parts : []
const hasCall = message => parts(message).some(part => part?.functionCall != null)
const pageSize = params => {
  const limit = Number(params.get('limit')) || 40
  return Math.min(100, Math.max(1, limit))
}

function conversationPage(state, url) {
  const params = url.searchParams, rows = state.rows, limit = pageSize(params)
  if (params.has('version') && Number(params.get('version')) !== state.version) return changed()
  const before = params.get('before'), after = params.get('after'), around = params.get('aroundSeq')
  let start, end, target
  if (around != null) {
    const seq = Number(around)
    let index = rows.findIndex(row => row.seq === seq && !row.activity)
    if (index < 0) index = rows.findIndex(row => row.activity && row.seq <= seq && (row.lastSeq ?? row.seq) >= seq)
    if (index >= 0) target = rows[index].key
    else {
      index = rows.findIndex(row => row.seq > seq)
      if (index < 0) index = rows.length
    }
    end = Math.min(rows.length, Math.max(limit, index + Math.floor((limit + 1) / 2)))
    start = Math.max(0, end - limit)
  } else if (before != null || after != null) {
    const index = rows.findIndex(row => row.key === (before ?? after))
    if (index < 0) return changed()
    if (before != null) { end = index; start = Math.max(0, end - limit) }
    else { start = index + 1; end = Math.min(rows.length, start + limit) }
  } else {
    end = rows.length
    start = Math.max(0, end - limit)
  }
  // Keep an Activity and its immediately following reply text on the same page.
  const pair = at => at > 0 && at < rows.length && rows[at - 1].activity != null && rows[at].kind === 'text'
  if (after == null && pair(start)) start--
  if (before == null && pair(end)) end++
  const page = {
    historyVersion: state.version, latestSeq: state.latestSeq, rows: rows.slice(start, end),
    hasEarlier: start > 0, hasLater: end < rows.length,
  }
  if (target != null) page.target = target
  if (start < end) {
    if (start > 0) page.prev = rows[start].key
    if (end < rows.length) page.next = rows[end - 1].key
  }
  return page
}

function detailsPage(state, url) {
  const params = url.searchParams, rowKey = params.get('row'), limit = pageSize(params)
  if (params.has('version') && Number(params.get('version')) !== state.version) return changed()
  const row = state.rows.find(item => item.key === rowKey && item.activity != null)
  if (!row) return changed()
  const messages = state.details[rowKey] || []
  const before = params.get('before'), after = params.get('after'), around = params.get('aroundSeq')
  const anchor = before ?? after
  const index = anchor == null ? -1 : messages.findIndex(message => Number(message.__meta?.seq) === keyPosition(anchor))
  if (anchor != null && (index < 0 || detailKey(messages[index]) !== anchor)) return changed()
  let start = after != null ? index + 1 : 0
  let end = before != null ? index : messages.length
  if (around != null) {
    const target = Number(around)
    const position = messages.findIndex(message => Number(message.__meta?.seq) === target)
    if (position < 0) return changed()
    // Start at the target, or its call, so an oversized earlier fragment cannot hide it.
    start = position > 0 && messages[position].role === 'tool' && hasCall(messages[position - 1]) ? position - 1 : position
  }
  const backwards = before != null || (anchor == null && around == null && row.activity?.dynamic === true)
  const batch = []
  let size = 0
  for (let position = backwards ? end - 1 : start; position >= start && position < end; position += backwards ? -1 : 1) {
    if (batch.length >= limit || size >= 512 * 1024) {
      const next = backwards ? position + 1 : position
      if (next <= 0 || next >= messages.length || messages[next].role !== 'tool' || !hasCall(messages[next - 1])) {
        if (backwards) start = next
        else end = next
        break
      }
    }
    const fragment = messages[position]
    size += jsonBytes(fragment)
    batch.push(fragment)
  }
  if (backwards) batch.reverse()
  const page = {
    historyVersion: state.version, latestSeq: state.latestSeq, row: rowKey, throughSeq: row.lastSeq ?? row.seq,
    messages: batch, hasEarlier: start > 0, hasLater: end < messages.length,
  }
  if (start < end) {
    page.through = detailKey(messages[end - 1])
    if (start > 0) page.prev = detailKey(messages[start])
    if (end < messages.length) page.next = detailKey(messages[end - 1])
  }
  return page
}

/** Handle the two Conversation read routes from an explicit store. */
export function conversationResponse(input, state, tail) {
  const url = input instanceof URL ? input : new URL(String(input), 'http://fixture.local')
  const isDetails = url.pathname.endsWith('/history/conversation/details')
  if (!isDetails && !url.pathname.endsWith('/history/conversation')) return null
  const page = isDetails ? detailsPage(state, url) : conversationPage(state, url)
  if (page.status) {
    const { status, ...body } = page
    return Response.json(body, { status })
  }
  if (!isDetails && url.searchParams.get('tail') === '1' && tail != null) {
    page.tail = typeof tail === 'function' ? tail() : tail
  }
  return Response.json(page)
}

/** Deep-copied latest display page; an update compares against the previous copy, like the feed. */
export function conversationLatestPage(state) {
  const page = conversationPage(state, new URL('http://fixture.local/history/conversation'))
  if (page.status) return page
  return { ...page, rows: JSON.parse(JSON.stringify(page.rows)) }
}

/** Changed suffix of two tail pages, mirroring ConversationFeed.Suffix. */
export function conversationSuffix(previousRows, rows) {
  let skip = 0, after
  if (previousRows?.length && rows.length) {
    let start = 0
    while (start < previousRows.length && previousRows[start]?.key !== rows[0]?.key) start++
    while (skip < rows.length && start + skip < previousRows.length
      && JSON.stringify(rows[skip]) === JSON.stringify(previousRows[start + skip])) skip++
    if (skip > 0) after = rows[skip - 1].key
  }
  return { ...(after !== undefined ? { after } : {}), rows: rows.slice(skip) }
}
