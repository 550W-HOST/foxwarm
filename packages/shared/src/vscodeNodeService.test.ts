import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAbsolutePath } from './vscodeNodeService';

test('Windows takes the Code form of a drive path and its own', () => {
  const windows = (value: string) => normalizeAbsolutePath(value, 'path', 'win32');
  assert.equal(windows('/D:/Users/ada/sub'), 'D:\\Users\\ada\\sub');
  assert.equal(windows('/D:'), 'D:\\');
  assert.equal(windows('D:\\Users\\ada'), 'D:\\Users\\ada');
  assert.throws(() => windows('Users/ada'), /absolute/);
  assert.equal(normalizeAbsolutePath('/D:/Users/../a', 'path', 'linux'), '/D:/a');
});
