import assert from 'node:assert/strict';
import test from 'node:test';
import { isOn, parseRanges, stepAt, typed } from '../src/scripts/storyClock.ts';

test('homepage stories show each element during its seconds', () => {
  const ranges = parseRanges('0-2.5,6-');
  assert.deepEqual([0, 2.4, 2.5, 5.9, 6, 100].map(time => isOn(ranges, time)), [true, true, false, false, true, true]);
  assert.deepEqual([0, 1, 1.5, 2, 9].map(time => typed(10, [1, 2], time)), [0, 0, 5, 10, 10]);
  assert.deepEqual([0, 1, 4.9, 5].map(time => stepAt([1, 5], time)), [-1, 0, 0, 1]);
});
