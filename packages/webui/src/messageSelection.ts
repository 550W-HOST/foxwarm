import { estimateTokenCount } from '../../shared/src/tokenCount'
import { isEffortChangeMessage, type Message } from './components/chatShared'
import { nextPairedToolResponse } from './components/timelineRows'
import { toolExchanges } from './toolExchanges'
import { formatMessageForContextEstimate, getPersistedReasoningTokens } from './components/contextScrollbarModel'

/** `m12` for msg#12, `b3` for B#3; null for a row that isn't an entry of the committed history. */
export function selectionKey(message: Message): string | null {
  if (!committed(message)) return null
  const meta = message.__meta!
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

/** The committed history in order: what is only drafted, queued or shown by this browser isn't part of it. */
const committed = (message: Message) => {
  const meta = message.__meta
  return !!meta && !meta.temporary && !meta.synthetic && !meta.queuedPreview && !meta.streaming
}

/**
 * The committed history as selectable entries, oldest first. The messages of a tool exchange are one
 * unit, as on the server: choosing any of them chooses all. The count is of the timeline's rows, so
 * it equals the checked boxes; a call and the result shown in its row count once.
 */
export class SelectableHistory {
  readonly keys: string[] = []
  private readonly messages: Message[] = []
  private readonly index = new Map<string, number>()
  /** The keys of the unit each entry belongs to. */
  private readonly units: string[][] = []
  /** Entries without a row of their own: results shown with their call, and effort changes. */
  private readonly rowless = new Set<Message>()

  constructor(history: readonly Message[]) {
    const rows = history.filter(committed)
    for (const { start, end } of toolExchanges(rows)) {
      const unit: string[] = []
      for (let at = start; at <= end; at++) {
        const message = rows[at], key = selectionKey(message)
        const paired = nextPairedToolResponse(rows, at)
        if (paired) this.rowless.add(paired)
        if (isEffortChangeMessage(message)) this.rowless.add(message)
        if (key === null || this.index.has(key)) continue
        this.index.set(key, this.keys.length)
        this.keys.push(key)
        this.messages.push(message)
        this.units.push(unit)
        unit.push(key)
      }
    }
  }

  has(key: string): boolean { return this.index.has(key) }

  /** Sets every unit from one entry to another, in either order. */
  set(selected: ReadonlySet<string>, from: string, to: string, chosen: boolean): Set<string> {
    const next = new Set(selected)
    const [first, last] = [this.index.get(from) ?? 0, this.index.get(to) ?? 0].sort((a, b) => a - b)
    for (const unit of new Set(this.units.slice(first, last + 1))) for (const key of unit) {
      if (chosen) next.add(key)
      else next.delete(key)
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
      if (!this.rowless.has(this.messages[at])) count++
      tokens += messageTokens(this.messages[at])
    })
    return { count, tokens }
  }
}
