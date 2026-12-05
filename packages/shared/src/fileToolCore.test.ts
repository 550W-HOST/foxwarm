import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'os';
import path from 'path';
import fs from 'fs-extra';
import { MAX_FULL_TEXT_READ_BYTES } from './boundedTextExcerpt';
import { readFileToolPath } from './fileToolCore';
import { nativeFileOperations } from './fileOperations';

const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');

test('read classifies image bytes without relying on the filename', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foxwarm-file-read-images-'));
  const rasters = [
    ['image/png', TINY_PNG],
    ['image/jpeg', Buffer.from('/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgj/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABykX//Z', 'base64')],
    ['image/webp', Buffer.from('UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=', 'base64')],
    ['image/gif', Buffer.from('R0lGODlhAQABAIAAAExpcf8AACH5BAUAAAAALAAAAAABAAEAAAICTAEAOw==', 'base64')],
    ['image/bmp', Buffer.from('Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AA==', 'base64')],
  ] as const;
  try {
    for (const [mimeType, image] of rasters) {
      const filePath = path.join(root, mimeType.slice('image/'.length));
      await fs.writeFile(filePath, image);
      const result = await readFileToolPath(filePath, filePath);
      assert.equal(typeof result, 'object', mimeType);
      assert.deepEqual((result as any).inlineData, { data: image.toString('base64'), mimeType });
      assert.equal((result as any).sizeBytes, image.length);
    }
    for (const name of ['sample.png', '1a52ea91704fd1c2', 'misleading.jpg', 'payload.txt']) {
      const filePath = path.join(root, name);
      await fs.writeFile(filePath, TINY_PNG);
      const ordinary = await readFileToolPath(filePath, name);
      const script = await readFileToolPath(filePath, name, 2, 2, nativeFileOperations, true);
      assert.deepEqual((ordinary as any).inlineData, { data: TINY_PNG.toString('base64'), mimeType: 'image/png' }, name);
      assert.deepEqual(script, ordinary, 'image reads retain their shape and ignore text line ranges');
    }
  } finally {
    await fs.remove(root);
  }
});

test('oversized scanner recognizes CRLF split across 64 KiB chunks and pending CR at EOF', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foxwarm-file-read-large-crlf-boundary-'));
  const filePath = path.join(root, 'large.txt');
  try {
    const firstLine = 'x'.repeat((64 * 1024) - 1);
    const source = `${firstLine}\r\n${'y'.repeat(MAX_FULL_TEXT_READ_BYTES)}\r`;
    await fs.writeFile(filePath, source);
    const firstResult = await readFileToolPath(filePath, 'large.txt', 1, 1) as string;
    assert.ok(firstResult.startsWith(`${firstLine}\r\n---\nSelected line 1.`));
    assert.doesNotMatch(firstResult, /File has no trailing newline/);

    const secondResult = await readFileToolPath(filePath, 'large.txt', 2, undefined) as string;
    assert.match(secondResult, /Selected line 2 of 2\./);
    assert.match(secondResult, new RegExp(`File size: ${Buffer.byteLength(source)} bytes\\.`));
    assert.doesNotMatch(secondResult, /File has no trailing newline/);
  } finally {
    await fs.remove(root);
  }
});

test('programmatic text reads expose exact data without changing ordinary display, directory or image results', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foxwarm-programmatic-read-'));
  const file = path.join(root, 'data.txt');
  try {
    for (const text of ['', '{"ok":true}', '\n\n', 'first\r\nsecond\rthird\n']) {
      await fs.writeFile(file, text);
      const ordinary = await readFileToolPath(file, 'data.txt');
      const script: any = await readFileToolPath(file, 'data.txt', undefined, undefined, nativeFileOperations, true);
      assert.equal(typeof ordinary, 'string');
      assert.equal(script.output, ordinary);
      assert.equal(script.content, text);
      assert.equal(script.truncated, false);
      assert.equal(script.selectedBytes, Buffer.byteLength(text));
      assert.equal(script.filePath, file);
    }
    const selected: any = await readFileToolPath(file, 'data.txt', 2, 2, nativeFileOperations, true);
    assert.equal(selected.content, 'second\r');
    assert.equal(selected.startLine, 2); assert.equal(selected.endLine, 2); assert.equal(selected.totalLines, 3);
    const absent: any = await readFileToolPath(file, 'data.txt', 9, 9, nativeFileOperations, true);
    assert.equal(absent.content, ''); assert.equal(absent.selectedBytes, 0); assert.equal(absent.truncated, false);
    assert.equal(await readFileToolPath(root, '.', undefined, undefined, nativeFileOperations, true), await readFileToolPath(root, '.'));
    const image = path.join(root, 'image.png'); await fs.writeFile(image, TINY_PNG);
    assert.deepEqual(await readFileToolPath(image, 'image.png', undefined, undefined, nativeFileOperations, true), await readFileToolPath(image, 'image.png'));
  } finally { await fs.remove(root); }
});
