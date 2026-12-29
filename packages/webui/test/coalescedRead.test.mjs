import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from 'typescript'

async function load(relativePath) {
  const source = await readFile(new URL(relativePath, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}

const { coalescedRead } = await load('../src/coalescedRead.ts')
const tick = () => new Promise(resolve => setTimeout(resolve, 5))

function harness() {
  const reads = []
  const applied = []
  const failed = []
  const reader = coalescedRead(signal => new Promise((resolve, reject) => { reads.push({ signal, resolve, reject }) }),
    value => applied.push(value), error => failed.push(error), 0)
  return { reader, reads, applied, failed }
}

test('requests during a read make exactly one read after it', async () => {
  const { reader, reads, applied } = harness()
  reader.start()
  for (let i = 0; i < 5; i++) reader.request()
  await tick()
  assert.equal(reads.length, 1)
  assert.equal(reads[0].signal.aborted, false)
  reads[0].resolve('first')
  // The queued read starts from a timer set after this settles, which a stalled process can
  // run after a fixed wait has already ended.
  while (reads.length < 2) await tick()
  reads[1].resolve('second')
  await tick()
  assert.equal(reads.length, 2)
  assert.deepEqual(applied, ['first', 'second'])
})

test('a burst while idle makes one read, and a failed read still runs the queued one', async () => {
  const { reader, reads, failed } = harness()
  reader.request()
  reader.request()
  await tick()
  assert.equal(reads.length, 1)
  reader.request()
  reads[0].reject(new Error('offline'))
  while (reads.length < 2) await tick()
  assert.equal(failed.length, 1)
})

test('stop aborts the running read at once and drops the queued one', async () => {
  const { reader, reads, applied, failed } = harness()
  reader.start()
  reader.request()
  reader.stop()
  assert.equal(reads[0].signal.aborted, true)
  reads[0].reject(new Error('aborted'))
  await tick()
  assert.equal(reads.length, 1)
  assert.deepEqual([applied, failed], [[], []])
})
