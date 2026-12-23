import test from 'node:test'
import assert from 'node:assert/strict'
import { prorate } from '../src/proration.js'

const start = Date.UTC(2026, 10, 1), end = Date.UTC(2026, 11, 1)
for (const [day, credit] of [[1, 30], [6, 25], [11, 20], [16, 15], [21, 10], [26, 5]])
  test(`plan changed on day ${day} credits ${credit}`, () => assert.equal(Math.round(prorate(30, start, end, Date.UTC(2026, 10, day))), credit))
