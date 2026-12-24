import testEnvironment from './test-process-env.cjs'
testEnvironment.initializeTestEnvironment()

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const unix = { skip: process.platform === 'win32' && 'Unix executable fixture' }

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-hosted-selection-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const bin = path.join(root, 'bin'), journal = path.join(root, 'calls.jsonl')
  await fs.mkdir(bin)
  await fs.writeFile(path.join(bin, 'dotnet'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(journal)}, JSON.stringify({args, backend:process.env.FOXWARM_TEST_BACKEND}) + '\\n');
if (args[0] === 'test') console.log('Passed! - Failed: 0, Passed: 1, Skipped: 0, Total: 1, Duration: 1 ms - Fixture.Tests.dll (net10.0)');
`, { mode: 0o755 })
  async function run({ filter, options = [], postgres = '', s3 = '' } = {}) {
    try {
      const result = await execFileAsync(process.execPath, ['scripts/test/run-tests.mjs', 'managed', ...(filter ? [`--filter=${filter}`] : []), ...options], {
        cwd: repo, timeout: 20_000,
        env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
          NODE_OPTIONS: '',
          FOXWARM_TEST_ARTIFACT_DIR: path.join(root, 'artifacts'),
          FOXWARM_TEST_PG_PREFIX: postgres, FOXWARM_TEST_PG_URL: '',
          FOXWARM_TEST_VERSITYGW: s3, FOXWARM_TEST_S3_URL: '' },
      })
      return { code: 0, ...result }
    } catch (error) { return error }
  }
  return { run,
    async calls() { return (await fs.readFile(journal, 'utf8')).trim().split('\n').map(JSON.parse) },
  }
}

test('without a PostgreSQL fixture the hosted batch is excluded with a notice', unix, async t => {
  const f = await fixture(t)
  const filter = 'FullyQualifiedName~Foxwarm.Tests.Alpha'
  const result = await f.run({ filter })
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /Hosted batch not run: set FOXWARM_TEST_PG_PREFIX or FOXWARM_TEST_PG_URL/)
  assert.match(result.stdout, /S3 batch not run: set FOXWARM_TEST_VERSITYGW or FOXWARM_TEST_S3_URL/)
  const calls = await f.calls()
  assert.equal(calls.length, 2)
  const args = calls[1].args
  assert.equal(args[args.indexOf('--filter') + 1], `(${filter})&Backend!=postgres&Backend!=s3`)
})

test('with a PostgreSQL fixture and no selection every managed test runs', unix, async t => {
  const f = await fixture(t)
  const result = await f.run({ postgres: '/fixture/postgres', s3: '/fixture/versitygw' })
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.doesNotMatch(result.stdout, /batch not run/)
  const calls = await f.calls()
  assert.deepEqual(calls.map(call => call.args[0]), ['restore', 'test', 'test'])
  assert(!calls[1].args.includes('--filter'))
  assert.equal(calls[1].backend, undefined)
  // The neutral classes run once more against the hosted stores.
  assert.equal(calls[2].args[calls[2].args.indexOf('--filter') + 1], 'Backend=neutral')
  assert.equal(calls[2].backend, 'postgres')
})

test('a managed selection with a PostgreSQL fixture reruns its neutral part on the hosted stores', unix, async t => {
  const f = await fixture(t)
  const result = await f.run({ filter: 'Backend=postgres|Backend=neutral', postgres: '/fixture/postgres' })
  assert.equal(result.code, 0, result.stdout + result.stderr)
  const [, first, second] = await f.calls()
  // Without the S3 fixture only its batch is excluded.
  assert.equal(first.args[first.args.indexOf('--filter') + 1], '(Backend=postgres|Backend=neutral)&Backend!=s3')
  assert.equal(second.args[second.args.indexOf('--filter') + 1], '(Backend=postgres|Backend=neutral)&Backend=neutral')
  assert.equal(second.backend, 'postgres')
})

test('--neutral=hosted runs the neutral classes on the hosted stores only', unix, async t => {
  const f = await fixture(t)
  const result = await f.run({ filter: 'Backend=postgres|Backend=neutral', options: ['--neutral=hosted'], postgres: '/fixture/postgres', s3: '/fixture/versitygw' })
  assert.equal(result.code, 0, result.stdout + result.stderr)
  const [, first, second] = await f.calls()
  assert.equal(first.args[first.args.indexOf('--filter') + 1], '(Backend=postgres|Backend=neutral)&Backend!=neutral')
  assert.equal(second.args[second.args.indexOf('--filter') + 1], '(Backend=postgres|Backend=neutral)&Backend=neutral')
  assert.equal(second.backend, 'postgres')
})

test('--neutral=hosted without PostgreSQL still runs the neutral classes on the file stores', unix, async t => {
  const f = await fixture(t)
  const result = await f.run({ options: ['--neutral=hosted'] })
  assert.equal(result.code, 0, result.stdout + result.stderr)
  const [, first] = await f.calls()
  assert.equal(first.args[first.args.indexOf('--filter') + 1], 'Backend!=postgres&Backend!=s3')
})
