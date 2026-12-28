import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const { outputFiles } = await esbuild.build({
  entryPoints: [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/components/timelineTime.ts')],
  bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
})
const load = async files => import(`data:text/javascript;base64,${Buffer.from(files[0].text).toString('base64')}`)
const { deriveTimelineTimeMarkers } = await load(outputFiles)

const minute = 60_000, start = Date.UTC(2026, 0, 5, 6, 30)
const row = (role, end, startedAt, meta) => ({ role, parts: [{ text: role }], __meta: { timestamp: start + end * minute, ...(startedAt === undefined ? {} : { llmRequestTiming: { startedAt: start + startedAt * minute } }), ...meta } })
const shown = messages => deriveTimelineTimeMarkers(messages, message => !!message.__meta.event).map(marker => marker && (marker.timestamp - start) / minute)

test('a request that started before the row above it ended shows no clock', () => {
  // The failed attempt in between ended three minutes later.
  assert.deepEqual(shown([row('user', 0.1), row('model', 3.2, undefined, { event: true }), row('model', 3.3, 0.2)]), [0.1, null, null])
})

test('a gap of a minute still shows the next clock', () => {
  assert.deepEqual(shown([row('user', 0.1), row('model', 0.5, 0.2), row('user', 2), row('model', 2.4, 2.1), row('user', 3.5)]), [0.1, null, 2, null, 3.5])
})

test('a slow request across midnight shows no earlier clock, in any view', async () => {
  const midnight = new Date(2026, 0, 6).getTime(), at = seconds => midnight + seconds * 1000
  const message = (role, end, startedAt) => ({ role, parts: [{ text: role }], __meta: { timestamp: at(end), ...(startedAt === undefined ? {} : { llmRequestTiming: { startedAt: at(startedAt) } }) } })
  assert.deepEqual(deriveTimelineTimeMarkers([message('user', -50), message('model', 70, -49), message('model', 71, -48)], () => false).map(marker => marker?.timestamp ?? null), [at(-50), null, null])
  const { conversationMarker } = await load((await esbuild.build({ entryPoints: [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/components/conversationActivity.ts')], bundle: true, write: false, format: 'esm', platform: 'browser', logLevel: 'silent' })).outputFiles)
  assert.equal(conversationMarker({ clockStart: at(-48), previousTime: at(70) }), null)
  assert.deepEqual(conversationMarker({ clockStart: at(5), previousTime: at(-5) }), { timestamp: at(5) })
})
