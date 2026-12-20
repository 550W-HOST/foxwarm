import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-user-message-source-test-'))
const bundledPath = path.join(tempDir, 'userMessageSource.mjs')

await esbuild.build({
  entryPoints: [path.join(webuiRoot, 'src/components/userMessageSource.ts')],
  outfile: bundledPath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})

const { formatUserMessageSource, getUserMessageSource, hasMultipleAuthors } = await import(pathToFileURL(bundledPath).href)
test.after(() => rm(tempDir, { recursive: true, force: true }))

const displayOf = (message) => {
  const source = getUserMessageSource(message)
  return source ? formatUserMessageSource(source) : null
}

const webuiEnvelope = (body = 'hello', attrs = 'channelType="webui" time="2026-01-01 00:00:00 +0000" hint="direct user message via channel"') => ({
  role: 'user',
  parts: [{ system: `<foxwarm-message type="channel" ${attrs}>\n${body}\n</foxwarm-message>` }],
})

const channelEnvelope = (attrs, body = 'hello') => ({
  role: 'user',
  parts: [{ system: `<foxwarm-message type="channel" ${attrs}>\n${body}\n</foxwarm-message>` }],
})

test('administrator WebUI input hides its source line', () => {
  const message = { ...webuiEnvelope(), __meta: { sender: { kind: 'administrator' } } }
  assert.equal(getUserMessageSource(message), null)
  assert.equal(getUserMessageSource(message, true).kind, 'webui')
  assert.equal(displayOf(message), null)
})

test('WebUI identity input shows only the identity name', () => {
  const message = { ...webuiEnvelope(), __meta: { sender: { kind: 'identity', id: 'guest-1' } } }
  assert.deepEqual(displayOf(message), { text: 'guest-1' })
})

test('account messages show the admission snapshot even without private sender evidence', () => {
  const author = { displayName: 'Ada', avatarUrl: 'https://example.test/avatar.png' }
  for (const sender of [undefined, { kind: 'administrator', accountId: 'private' }, { kind: 'account', accountId: 'private' }]) {
    assert.deepEqual(displayOf({ ...webuiEnvelope(), __meta: { author, sender } }), { text: 'Ada', avatarUrl: author.avatarUrl })
  }
  for (const fallback of ['admin', 'guest']) {
    const message = { ...webuiEnvelope(), __meta: { author: { fallback } } }
    assert.deepEqual(displayOf(message), { text: fallback === 'guest' ? 'Guest' : 'Administrator' })
  }
})

test('the loaded history counts distinct authors, ignoring model rows and notices', () => {
  const message = (name, id) => ({ ...webuiEnvelope(), __meta: { author: { displayName: name }, sender: id && { kind: 'account', accountId: id } } })
  const notice = { role: 'user', parts: [{ system: '<foxwarm-system kind="timer" />' }] }
  assert.equal(hasMultipleAuthors([message('Ada', 'one'), notice, { role: 'model' }, message('Ada L.', 'one')]), false)
  assert.equal(hasMultipleAuthors([message('Ada', 'one'), message('Ada', 'two')]), true)
  assert.equal(hasMultipleAuthors([message('Ada'), message('Ada')]), false)
  assert.equal(hasMultipleAuthors([message('Ada'), message('Lin')]), true)
  assert.equal(hasMultipleAuthors([message('Ada'), webuiEnvelope()]), true)
})

test('WebUI input without sender evidence shows nothing', () => {
  assert.equal(displayOf(webuiEnvelope()), null)
  assert.deepEqual(getUserMessageSource(webuiEnvelope(), true), { kind: 'webui', name: 'Administrator' })
  const split = {
    role: 'user',
    parts: [{ system: '<foxwarm-message type="channel" channelType="webui">' }, { text: 'hello' }, { system: '</foxwarm-message>' }],
  }
  assert.equal(displayOf(split), null)
})

test('old messages without a channel envelope show nothing', () => {
  assert.equal(displayOf({ role: 'user', parts: [{ text: 'hello' }] }), null)
})

test('legacy text-backed channel envelope still shows its source', () => {
  const message = { role: 'user', parts: [{ text: '<foxwarm-message type="channel" channelType="telegram" sender="Alice">\nhello\n</foxwarm-message>' }] }
  assert.deepEqual(displayOf(message), { text: 'Telegram · Alice' })
})

test('an example channel envelope in authored text is not sender evidence', () => {
  const text = '<foxwarm-message type="channel" channelType="matrix" sender="@quoted:example.org">\nExample\n</foxwarm-message>'
  const message = { role: 'user', parts: [{ text }] }
  assert.equal(displayOf({ ...message, __meta: { clientMessageId: 'local', optimistic: true } }), null)
  assert.equal(displayOf({ ...message, __meta: { queuedPreview: true, queueType: 'user' } }), null)
  assert.equal(displayOf({ role: 'user', parts: [{ text: 'Example:' }, { text }] }), null)
  assert.equal(displayOf(webuiEnvelope(text)), null)
})

test('external channel input shows localized type, instance and sender', () => {
  const message = channelEnvelope('channelInstanceId="wecom-main" channelType="wework" conversationId="chat-1" channelTargetId="wecom-main:chat-1" sender="Alice"')
  assert.deepEqual(displayOf(message), {
    text: 'WeCom · wecom-main · Alice',
    title: 'conversationId: chat-1\nchannelTargetId: wecom-main:chat-1',
  })
})

test('external channel omits a sender or instance that adds nothing', () => {
  assert.deepEqual(displayOf(channelEnvelope('channelType="telegram" channelInstanceId="telegram"')), { text: 'Telegram' })
  assert.deepEqual(displayOf(channelEnvelope('channelType="telegram" channelInstanceId="tg-ops" sender="Bob"')), { text: 'Telegram · tg-ops · Bob' })
  assert.deepEqual(displayOf(channelEnvelope('channelType="foxwarm-bridge" channelInstanceId="bridge-a"')), { text: 'foxwarm-bridge · bridge-a' })
})
