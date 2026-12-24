import assert from 'node:assert/strict';
import test from 'node:test';
import { contextBlocks, growTree } from '../src/scripts/summaryTree.ts';

test('the summary tree on the features page follows the compaction rule', () => {
  const all = growTree(2500);
  const levels = n => contextBlocks(all, n).map(block => block.level);
  assert.deepEqual(levels(4), [2, 1, 1]);
  assert.deepEqual(levels(10), [3, 2, 2, 1, 1]);
  assert.deepEqual(levels(22), [4, 3, 3, 2, 2, 1, 1]);
  // The page states the counts for 100 and 1,000 compactions in its text.
  assert.deepEqual([100, 500, 1000, 2500].map(n => levels(n).length), [13, 20, 22, 25]);
  // The blocks in context cover the whole history without gaps or overlaps.
  for (const n of [1, 37, 1000]) {
    assert.equal(contextBlocks(all, n).reduce((at, block) => (assert.equal(block.start, at), block.end), 0), n);
  }
});
