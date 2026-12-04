import type { Terminal } from '@xterm/xterm'

// Even when JSON-escaped, one batch fits the terminal stream's input frame.
const MAX_PENDING_CODE_UNITS = 16 * 1024

/** Each attach attempt owns its input, starting before terminal lookup or creation. */
export function attachTerminalInput(term: Terminal, isParsingBacklog: () => boolean, onOverflow: () => void) {
  let pending: string | null = ''
  let socket: WebSocket | null = null
  let disposed = false
  function input(data: string) {
    if (isParsingBacklog()) return
    if (socket) {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data }))
    } else if (pending !== null) {
      if (pending.length + data.length <= MAX_PENDING_CODE_UNITS) {
        pending += data
      } else {
        // Discard the batch rather than forward a truncated command.
        pending = null
        onOverflow()
      }
    }
  }
  const text = term.onData(input)
  const binary = term.onBinary(input)
  function dispose() {
    disposed = true
    pending = null
    socket = null
    text.dispose()
    binary.dispose()
  }
  return {
    connect(ws: WebSocket) {
      if (disposed || ws.readyState !== WebSocket.OPEN) return false
      socket = ws
      if (pending) input(pending)
      pending = null
      return true
    },
    dispose,
    failAttach() {
      if (!socket) dispose()
    },
  }
}

/** Suppress xterm's replies while it parses historical output, but accept keys while its write is scheduled. */
export function replayTerminalBacklog(term: Terminal, backlog: string, setParsing: (value: boolean) => void, done: () => void) {
  if (!backlog) {
    term.reset()
    done()
    return
  }
  // RIS resets the terminal in-band. xterm runs its built-in parser handlers synchronously,
  // so the reset and backlog in this single write run together, between browser input events.
  let reset: { dispose(): void }
  // Arm the handler after any writes still pending from the previous connection.
  term.write('', () => {
    reset = term.parser.registerEscHandler({ final: 'c' }, () => {
      setParsing(true)
      return false // let xterm perform the reset
    })
  })
  term.write('\x1bc' + backlog, () => {
    reset.dispose()
    setParsing(false)
    done()
  })
}
