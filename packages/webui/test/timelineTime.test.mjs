import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const { outputFiles } = await esbuild.build({
  entryPoints: [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/components/timelineTime.ts')],
  bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
})
const { deriveTimelineTimeMarkers } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`)

const minute = 60_000, start = Date.UTC(2026, 0, 5, 6, 30)
const row = (role, end, startedAt, meta) => ({ role, parts: [{ text: role }], __meta: { timestamp: start + end * minute, ...(startedAt === undefined ? {} : { llmRequestTiming: { startedAt: start + startedAt * minute } }), ...meta } })
const shown = messages => deriveTimelineTimeMarkers(messages, message => !!message.__meta.event).map(marker => marker && (marker.timestamp - start) / minute)

test('a request that started in the minute already shown does not repeat its clock', () => {
  // The failed attempt in between ended three minutes later, which moved the comparison on.
  assert.deepEqual(shown([row('user', 0.1), row('model', 3.2, undefined, { event: true }), row('model', 3.3, 0.2)]), [0.1, null, null])
})

test('a gap of a minute still shows the next clock', () => {
  assert.deepEqual(shown([row('user', 0.1), row('model', 0.5, 0.2), row('user', 2), row('model', 2.4, 2.1), row('user', 3.5)]), [0.1, null, 2, null, 3.5])
})
