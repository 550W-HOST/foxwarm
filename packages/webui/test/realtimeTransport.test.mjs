import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

globalThis.window = {
  location: { pathname: '/', origin: 'http://localhost' },
  setTimeout,
  clearTimeout,
  addEventListener() {},
}

async function loadTransport() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/realtime.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

class FakeSocket {
  readyState = 0
  sent = []
  closes = []
  onopen = null
  onmessage = null
  onclose = null
  onerror = null

  open() {
    this.readyState = 1
    this.onopen?.({})
  }

  receive(payload) {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }

  send(value) {
    this.sent.push(JSON.parse(value))
  }

  close(code, reason) {
    this.readyState = 3
    this.closes.push({ code, reason })
  }

  drop() {
    this.readyState = 3
    this.onclose?.({})
  }
}

function fakeClock() {
  let nextId = 1
  const timers = new Map()
  return {
    setTimer(callback, delayMs) {
      const id = nextId++
      timers.set(id, { callback, delayMs })
      return id
    },
    clearTimer(id) { timers.delete(id) },
    runNext() {
      const next = [...timers.entries()][0]
      if (!next) return
      timers.delete(next[0])
      next[1].callback()
    },
    pendingCount() { return timers.size },
  }
}

test('Conversation projections share one feed per option set without taking the technical transcript', async () => {
  const { WebUiRealtimeTransport } = await loadTransport()
  const socket = new FakeSocket()
  const transport = new WebUiRealtimeTransport({ createSocket: () => socket })
  const read = [], alternate = [], full = []
  const projection = 'commentary=1&communications=all&usage=1'
  const other = projection.replace('usage=1', 'usage=0')
  const open = (list, projection, expanded = false) => transport.subscribeSession('alias', { onMessage: frame => list.push(frame.type) }, projection ? { projection, expanded } : undefined)
  open(read, projection)
  const close = open([], projection, true)
  open(alternate, other)
  open(full)
  socket.open(); socket.receive({ type: 'connected' })
  assert.deepEqual(socket.sent.at(-1).conversations, [{ sessionId: 'alias', projection, expanded: true }, { sessionId: 'alias', projection: other, expanded: false }])
  socket.receive({ type: 'subscriptions-accepted', revision: 4, sessionResolutions: { alias: 'main' } })
  socket.receive({ type: 'message', sessionId: 'main', message: { role: 'tool' } })
  socket.receive({ type: 'conversation-patch', projection, sessionId: 'main' })
  assert.deepEqual(read, ['conversation-patch'])
  assert.deepEqual(alternate, [])
  assert.deepEqual(full, ['message'])
  const count = socket.sent.length
  close.setExpanded(false)
  assert.equal(socket.sent.length, count + 1)
  assert.equal(socket.sent.at(-1).conversations[0].expanded, false)
  close.setExpanded(true)
  assert.equal(socket.sent.length, count + 2)
  assert.equal(socket.sent.at(-1).conversations[0].expanded, true)
  close()
  assert.equal(socket.sent.at(-1).conversations[0].expanded, false)
})

test('one realtime transport multiplexes every page subscription onto one socket', async () => {
  const { WebUiRealtimeTransport } = await loadTransport()
  const sockets = []
  const clock = fakeClock()
  const transport = new WebUiRealtimeTransport({
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    random: () => 0.5,
  })
  const listA = []
  const listB = []
  const sessionMessages = []
  const opens = []
  const statuses = []
  const unsubscribeListA = transport.subscribeSessionList(['main-list-alias'], { onMessage: message => listA.push(message), onOpen: generation => opens.push(`list-a:${generation}`) })
  const unsubscribeListB = transport.subscribeSessionList(['child/one'], { onMessage: message => listB.push(message), onOpen: generation => opens.push(`list-b:${generation}`) })
  const unsubscribeSession = transport.subscribeSession('main-alias', {
    onMessage: message => sessionMessages.push(message),
    onOpen: generation => opens.push(`session:${generation}`),
    onStatus: status => statuses.push(status),
  })

  assert.equal(sockets.length, 1)
  assert.equal(transport.getUnderlyingConnectionCount(), 1)
  sockets[0].open()
  assert.deepEqual(sockets[0].sent, [], 'wait for the authenticated server handler before sending subscriptions')
  sockets[0].receive({ type: 'connected' })
  assert.deepEqual(sockets[0].sent, [{
    type: 'set-subscriptions',
    revision: 3,
    sessionListActive: true,
    sessionListIds: ['main-list-alias', 'child/one'],
    sessionIds: ['main-alias'],
  }])

  sockets[0].receive({ type: 'subscriptions-accepted', revision: 3, sessionListResolutions: { 'main-list-alias': 'agent/main', 'child/one': 'child/one' }, sessionResolutions: { 'main-alias': 'agent/main' } })
  sockets[0].receive({ type: 'session-state', sessionId: 'agent/main', session: { id: 'agent/main' } })
  sockets[0].receive({ type: 'session-list-delta', sessions: [{ id: 'agent/main' }], deletedIds: [] })
  sockets[0].receive({ type: 'subscriptions-applied', revision: 3 })
  assert.equal(sessionMessages.length, 1)
  assert.equal(listA.length, 1)
  assert.equal(listB.length, 0)
  sockets[0].receive({ type: 'session-list-delta', sessions: [{ id: 'child/one' }], deletedIds: [] })
  assert.equal(listA.length, 1)
  assert.equal(listB.length, 1)
  assert.deepEqual(opens, ['list-a:1', 'list-b:1', 'session:1'])
  assert.equal(statuses.at(-1), 'connected')

  unsubscribeListA()
  assert.equal(sockets.length, 1)
  assert.deepEqual(sockets[0].sent.at(-1), {
    type: 'set-subscriptions',
    revision: 4,
    sessionListActive: true,
    sessionListIds: ['child/one'],
    sessionIds: ['main-alias'],
  })
  sockets[0].receive({ type: 'message', sessionId: 'agent/main', message: { text: 'arrived before revision four was accepted' } })
  assert.equal(sessionMessages.length, 2, 'unrelated subscription churn preserves the last accepted alias mapping')

  const laterOpens = []
  const unsubscribeLaterSession = transport.subscribeSession('child/two', { onMessage() {}, onOpen: generation => laterOpens.push(`child/two:${generation}`) })
  assert.deepEqual(sockets[0].sent.at(-1), {
    type: 'set-subscriptions',
    revision: 5,
    sessionListActive: true,
    sessionListIds: ['child/one'],
    sessionIds: ['main-alias', 'child/two'],
  })
  sockets[0].receive({ type: 'subscriptions-accepted', revision: 5, sessionListResolutions: { 'child/one': 'child/one' }, sessionResolutions: { 'main-alias': 'agent/main', 'child/two': 'child/two' } })
  assert.deepEqual(laterOpens, ['child/two:1'])
  assert.deepEqual(opens, ['list-a:1', 'list-b:1', 'session:1'], 'existing consumers do not bootstrap again for an unrelated subscription')
  unsubscribeLaterSession()

  sockets[0].drop()
  assert.equal(clock.pendingCount(), 1)
  assert.equal(statuses.at(-1), 'reconnecting')
  clock.runNext()
  assert.equal(sockets.length, 2)
  sockets[1].open()
  assert.deepEqual(sockets[1].sent, [])
  sockets[1].receive({ type: 'connected' })
  assert.deepEqual(sockets[1].sent.at(-1), {
    type: 'set-subscriptions',
    revision: 6,
    sessionListActive: true,
    sessionListIds: ['child/one'],
    sessionIds: ['main-alias'],
  })
  sockets[1].receive({ type: 'subscriptions-accepted', revision: 6, sessionListResolutions: { 'child/one': 'child/one' }, sessionResolutions: { 'main-alias': 'agent/main' } })
  assert.deepEqual(opens, ['list-a:1', 'list-b:1', 'session:1', 'list-b:2', 'session:2'], 'physical reconnect opens every retained logical subscription with a new generation')

  unsubscribeListB()
  unsubscribeSession()
  assert.equal(transport.getUnderlyingConnectionCount(), 0)
  assert.equal(clock.pendingCount(), 0)
  assert.equal(sockets[1].closes.at(-1).reason, 'No realtime subscribers')
})

test('the overview topic rides the shared socket and drops frames of a replaced topic ID', async () => {
  const { WebUiRealtimeTransport } = await loadTransport()
  const sockets = []
  const clock = fakeClock()
  const transport = new WebUiRealtimeTransport({
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    random: () => 0.5,
  })
  const first = []
  const statuses = []
  const unsubscribeFirst = transport.subscribeOverview({ onMessage: frame => first.push(frame), onStatus: status => statuses.push(status) })
  sockets[0].open()
  sockets[0].receive({ type: 'connected' })
  const request = sockets[0].sent.at(-1)
  assert.equal(request.type, 'set-subscriptions')
  assert.equal(request.sessionListActive, false)
  assert.match(request.overview.id, /^overview:/)
  const firstId = request.overview.id
  sockets[0].receive({ type: 'subscriptions-accepted', revision: request.revision, sessionListResolutions: {}, sessionResolutions: {} })
  sockets[0].receive({ type: 'subscriptions-applied', revision: request.revision })
  sockets[0].receive({ type: 'overview-snapshot', overviewId: firstId, topology: {} })
  sockets[0].receive({ type: 'overview-delta', overviewId: 'overview:stale', events: [] })
  assert.deepEqual(first.map(frame => frame.type), ['overview-snapshot'])
  assert.equal(statuses.at(-1), 'connected')

  // A second subscriber renews the topic: both start again from the snapshot of the new ID.
  const second = []
  const unsubscribeSecond = transport.subscribeOverview({ onMessage: frame => second.push(frame) })
  const renewed = sockets[0].sent.at(-1).overview.id
  assert.notEqual(renewed, firstId)
  sockets[0].receive({ type: 'overview-delta', overviewId: firstId, events: [] })
  sockets[0].receive({ type: 'overview-snapshot', overviewId: renewed, topology: {} })
  assert.deepEqual(first.map(frame => frame.type), ['overview-snapshot', 'overview-snapshot'])
  assert.deepEqual(second.map(frame => frame.type), ['overview-snapshot'])

  unsubscribeSecond()
  assert.equal(sockets[0].sent.at(-1).overview.id, renewed, 'one remaining subscriber keeps the topic')
  unsubscribeFirst()
  assert.equal(sockets[0].sent.length, 3, 'the last subscriber leaving closes the socket instead')
  assert.equal(transport.getUnderlyingConnectionCount(), 0)
  assert.equal(sockets[0].closes.at(-1).reason, 'No realtime subscribers')
})

test('disposed transport fences stale socket callbacks and reconnect timers', async () => {
  const { WebUiRealtimeTransport } = await loadTransport()
  const sockets = []
  const clock = fakeClock()
  const transport = new WebUiRealtimeTransport({
    createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    random: () => 0.5,
  })
  transport.subscribeSession('agent/main', { onMessage() {} })
  sockets[0].open()
  sockets[0].drop()
  assert.equal(clock.pendingCount(), 1)
  transport.dispose()
  assert.equal(clock.pendingCount(), 0)
  sockets[0].onclose?.({})
  assert.equal(clock.pendingCount(), 0)
  assert.equal(sockets.length, 1)
})
