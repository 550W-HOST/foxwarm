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

const changed = () => Response.json({ error: 'Conversation changed.' }, { status: 409 })
const detailKey = message => `${message.__meta?.seq}:0:detail:0`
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
    let index = rows.findIndex(row => row.seq === seq && row.kind !== 'activity')
    if (index < 0) index = rows.findIndex(row => row.kind === 'activity' && row.seq <= seq && row.lastSeq >= seq)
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
  const pair = at => at > 0 && at < rows.length && rows[at - 1].kind === 'activity' && rows[at].kind === 'text'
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
  return Response.json(page)
}

function detailsPage(state, url) {
  const params = url.searchParams, rowKey = params.get('row'), limit = pageSize(params)
  if (params.has('version') && Number(params.get('version')) !== state.version) return changed()
  const row = state.rows.find(item => item.key === rowKey && item.kind === 'activity')
  if (!row) return changed()
  const messages = state.details[rowKey] || []
  const before = params.get('before'), after = params.get('after'), around = params.get('aroundSeq')
  let start = 0, end = Math.min(messages.length, limit)
  if (around != null) {
    const position = messages.findIndex(message => message.__meta?.seq === Number(around))
    if (position < 0) return changed()
    start = Math.max(0, position - Math.floor(limit / 2))
    end = Math.min(messages.length, start + limit)
  } else if (before != null || after != null) {
    const position = messages.findIndex(message => detailKey(message) === (before ?? after))
    if (position < 0) return changed()
    if (after != null) { start = position + 1; end = Math.min(messages.length, start + limit) }
    else { end = position; start = Math.max(0, end - limit) }
  }
  const page = {
    historyVersion: state.version, latestSeq: state.latestSeq, row: rowKey, throughSeq: row.lastSeq,
    messages: messages.slice(start, end), hasEarlier: start > 0, hasLater: end < messages.length,
  }
  if (start < end) {
    if (start > 0) page.prev = detailKey(messages[start])
    if (end < messages.length) page.next = detailKey(messages[end - 1])
  }
  return Response.json(page)
}

/** Handle the two Conversation read routes from an explicit store. */
export function conversationResponse(input, state) {
  const url = input instanceof URL ? input : new URL(String(input), 'http://fixture.local')
  if (url.pathname.endsWith('/history/conversation/details')) return detailsPage(state, url)
  if (url.pathname.endsWith('/history/conversation')) return conversationPage(state, url)
  return null
}
