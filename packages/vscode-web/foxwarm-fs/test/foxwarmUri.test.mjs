import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import Module from 'node:module';

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'vscode') {
    return {};
  }
  return originalLoad.call(this, request, parent, isMain);
};

const require = createRequire(import.meta.url);
const { buildFoxwarmNodeUriString, parseFoxwarmUri } = require('../dist/extension.js');

function uri(input) {
  const parsed = new URL(input);
  return {
    scheme: parsed.protocol.slice(0, -1),
    authority: parsed.host,
    path: parsed.pathname,
    toString: () => input,
  };
}

test('parses legacy node path URI shape for existing links', () => {
  assert.deepEqual(parseFoxwarmUri(uri('foxwarm://node/master/app')), {
    namespace: 'node',
    nodeId: 'master',
    realPath: '/app',
  });
});

test('qualified Provider IDs stay one encoded authority and preserve the target path', () => {
  const encoded = buildFoxwarmNodeUriString('development/worker:one', '/workspace/file.txt');
  assert.deepEqual(parseFoxwarmUri(uri(encoded)), {
    namespace: 'node', nodeId: 'development/worker:one', realPath: '/workspace/file.txt',
  });
});
