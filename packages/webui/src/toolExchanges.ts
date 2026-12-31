import type { Message } from './components/chatShared'

// The browser's copy of `CompactCandidateBuilder.Exchanges`: the messages a tool call belongs with.
// The server refuses to delete part of an exchange, so both must agree; the cases in
// test/fixtures/toolExchanges.json run against both.

const calls = (message: Message) => message.parts.some(part => part.functionCall)

const searchBlocks = (message: Message) => message.parts.flatMap(part => {
  const native = part.providerMeta?.anthropic
  return typeof native?.sourceModelId === 'string' && Array.isArray(native.contentBlocks) ? native.contentBlocks : []
}).filter(block => block?.type === 'web_search_tool_result' || block?.type === 'server_tool_use' && block.name === 'web_search')

/** The searches still waiting for a result after this response, which answers or abandons earlier ones. */
function pendingSearches(message: Message): Set<string> {
  const pending = new Set<string>()
  for (const block of searchBlocks(message)) {
    if (block.type === 'server_tool_use') { if (block.id) pending.add(block.id) }
    else pending.delete(block.tool_use_id)
  }
  return pending
}

function isCompactionNotice(text: string): boolean {
  const opening = /^<foxwarm-([a-z0-9_-]+)\b([^>]*)>/i.exec(text)
  if (opening?.[1].toLowerCase() === 'system') {
    const attribute = (name: string) => [...opening[2].matchAll(/([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*"([^"]*)"/g)].findLast(match => match[1] === name)?.[2]
    return attribute('kind') === 'session-boundary' && attribute('event') === 'compact-completed'
  }
  return /^(Compaction completed\.|\*\*COMPACTION COMPLETED\.|Manual compaction completed\.)/.test(text)
}

/** Rows that may stand inside an exchange without ending it: display-only ones and compaction notices. */
const transparent = (message: Message) => message.modelVisible === false
  || message.parts.some(part => typeof part.system === 'string' && isCompactionNotice(part.system.trim()))
  && !message.parts.some(part => part.text?.trim() && !part.systemPayload || part.thinking?.trim()
    || part.functionCall || part.functionResponse || part.inlineData || part.inlineDataRef)

/** Where the exchange or the single message at each start ends, in order; together they cover the history. */
export function toolExchanges(history: readonly Message[]): { start: number; end: number }[] {
  const block = (message: Message) => !!message.__meta?.contextBlock
  const counts = new Map<number, number>()
  for (const message of history) {
    const seq = message.__meta?.seq
    if (seq && !block(message)) counts.set(seq, (counts.get(seq) ?? 0) + 1)
  }
  const end = (start: number) => {
    const first = history[start]
    let pending = pendingSearches(first)
    if (first.role !== 'model' || !calls(first) && !searchBlocks(first).some(item => item.type === 'server_tool_use')) return start
    let last = start, local = calls(first), walked = first.__meta?.seq
    for (let next = start + 1; next < history.length; next++) {
      const message = history[next], seq = message.__meta?.seq
      if (block(message) || message.__meta?.preservedFromBlockId && !first.__meta?.preservedFromBlockId
        || !seq || counts.get(seq) !== 1 || walked && seq <= walked) break
      walked = seq
      if (message.role === 'tool' && (local || pending.size)) last = next
      else if (transparent(message)) continue
      else if (message.role === 'model' && pending.size) {
        pending = pendingSearches(message)
        local = calls(message)
        last = next
      } else break
    }
    return last
  }
  const exchanges = []
  for (let start = 0; start < history.length; start++) {
    const last = end(start)
    exchanges.push({ start, end: last })
    start = last
  }
  return exchanges
}
