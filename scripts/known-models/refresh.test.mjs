import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPricing } from './refresh.mjs'

const tier = { type: 'context', size: 100000 }

test('input uses the listed write rate; missing read rates use ordinary input', () => {
  const cost = {
    input: 2, cache_write: 3, output: 10,
    tiers: [{ tier, input: 4, cache_write: 7, output: 15 }],
  }
  assert.deepEqual(buildPricing({ cost }).pricing, {
    input: 3, cached: 2, output: 10,
    longContext: { above: 100000, input: 7, cached: 4, output: 15 },
  })
})

test('free writes preserve ordinary input, including zero; free reads stay free', () => {
  const cost = {
    input: 2, cache_write: 0, cache_read: 0.2, output: 10,
    tiers: [{ tier, input: 4, cache_write: 0, cache_read: 0, output: 15 }],
  }
  assert.deepEqual(buildPricing({ cost }).pricing, {
    input: 2, cached: 0.2, output: 10,
    longContext: { above: 100000, input: 4, cached: 0, output: 15 },
  })
  assert.deepEqual(buildPricing({ cost: { input: 0, cache_write: 0, output: 1 } }).pricing,
    { input: 0, cached: 0, output: 1 })
})

test('missing and nonnumeric write prices fall back independently per tier', () => {
  const cost = {
    input: 2, cache_write: 3, cache_read: 0.2, output: 10,
    tiers: [{ tier, input: 4, cache_read: 0.4, output: 15 }],
  }
  assert.deepEqual(buildPricing({ cost }).pricing, {
    input: 3, cached: 0.2, output: 10,
    longContext: { above: 100000, input: 4, cached: 0.4, output: 15 },
  })
  const other = {
    input: 2, cache_write: '3', output: 10,
    tiers: [{ tier, input: 4, cache_write: 7, cache_read: 0, output: 15 }],
  }
  assert.deepEqual(buildPricing({ cost: other }).pricing, {
    input: 2, cached: 2, output: 10,
    longContext: { above: 100000, input: 7, cached: 0, output: 15 },
  })
})
