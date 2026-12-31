import { estimateTokenCount } from '../../shared/src/tokenCount'
import { isEffortChangeMessage, type Message } from './components/chatShared'
import { formatMessageForContextEstimate, getPersistedReasoningTokens } from './components/contextScrollbarModel'

/** `m12` for msg#12, `b3` for B#3; null for a row that isn't an entry of the committed history. */
export function selectionKey(message: Message): string | null {
  const meta = message.__meta
  if (!meta || meta.temporary || meta.synthetic || meta.queuedPreview || meta.streaming) return null
  const block = meta.contextBlock?.id
  if (block) return `b${block}`
  return typeof meta.seq === 'number' && meta.seq > 0 ? `m${meta.seq}` : null
}

export const selectionReference = (key: string) => key[0] === 'b' ? `B#${key.slice(1)}` : `msg#${key.slice(1)}`

/** The request's two lists. */
export function selectionTargets(keys: Iterable<string>): { messages: number[]; blocks: number[] } {
  const all = [...keys]
  const ids = (kind: string) => all.filter(key => key[0] === kind).map(key => Number(key.slice(1)))
  return { messages: ids('m'), blocks: ids('b') }
}

const estimates = new WeakMap<Message, number>()

function messageTokens(message: Message): number {
  let tokens = estimates.get(message)
  if (tokens === undefined) {
    tokens = estimateTokenCount(formatMessageForContextEstimate(message)) + (getPersistedReasoningTokens(message)
      ?? message.parts.reduce((sum, part) => sum + estimateTokenCount(part.thinking || ''), 0))
    estimates.set(message, tokens)
  }
  return tokens
}

/**
 * The committed history as selectable entries, oldest first. A tool call and its results are one
 * unit, as on the server (`CompactCandidateBuilder.Exchanges`): choosing any of them chooses all,
 * and they count as one, like the one row they share.
 */
export class SelectableHistory {
  readonly keys: string[] = []
  private readonly messages: Message[] = []
  private readonly index = new Map<string, number>()
  /** Where the unit of each entry starts, and where it ends. */
  private readonly unit: { start: number; end: number }[] = []

  constructor(history: readonly Message[]) {
    for (const message of history) {
      const key = selectionKey(message)
      if (key === null || this.index.has(key)) continue
      this.index.set(key, this.keys.length)
      this.keys.push(key)
      this.messages.push(message)
    }
    for (let start = 0; start < this.messages.length; start++) {
      let end = start
      if (this.messages[start].role === 'model' && this.messages[start].parts.some(part => part.functionCall)) {
        for (let next = start + 1; next < this.messages.length; next++) {
          if (this.messages[next].role === 'tool') end = next
          else if (this.messages[next].modelVisible !== false) break
        }
      }
      const unit = { start, end }
      for (; start < end; start++) this.unit.push(unit)
      this.unit.push(unit)
    }
  }

  has(key: string): boolean { return this.index.has(key) }

  /** Sets every unit from one entry to another, in either order. */
  set(selected: ReadonlySet<string>, from: string, to: string, chosen: boolean): Set<string> {
    const next = new Set(selected)
    const [first, last] = [this.index.get(from) ?? 0, this.index.get(to) ?? 0].sort((a, b) => a - b)
    for (let at = this.unit[first].start; at <= this.unit[last].end; at++) {
      if (chosen) next.add(this.keys[at])
      else next.delete(this.keys[at])
    }
    return next
  }

  /** Everything from the earliest chosen entry to the end. */
  rest(selected: ReadonlySet<string>): Set<string> {
    const first = this.keys.findIndex(key => selected.has(key))
    return new Set(first < 0 ? [] : this.keys.slice(first))
  }

  summary(selected: ReadonlySet<string>): { count: number; tokens: number } {
    let count = 0
    let tokens = 0
    this.keys.forEach((key, at) => {
      if (!selected.has(key)) return
      // The timeline has no row for an effort change.
      if (this.unit[at].start === at && !isEffortChangeMessage(this.messages[at])) count++
      tokens += messageTokens(this.messages[at])
    })
    return { count, tokens }
  }
}
