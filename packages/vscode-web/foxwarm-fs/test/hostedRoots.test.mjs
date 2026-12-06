import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import Module from 'node:module';

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'vscode') return {};
  return originalLoad.call(this, request, parent, isMain);
};

const require = createRequire(import.meta.url);
const {
  normalizeConfigFilesResponse,
  normalizeWorkspaceRootsResponse,
} = require('../dist/extension.js');

test('a runtime without master has no app/data roots and no config associations', () => {
  const response = { version: 1, roots: {}, configFiles: null };
  assert.equal(normalizeWorkspaceRootsResponse(response), null);
  assert.equal(normalizeConfigFilesResponse(response), null);
});

test('managed root commands are hidden when the hosted workspace has no roots', () => {
  const palette = require('../package.json').contributes.menus.commandPalette;
  for (const id of ['foxwarm-fs.openAppFolder', 'foxwarm-fs.openDataFolder'])
    assert.deepEqual(palette.filter(entry => entry.command === id), [{ command: id, when: '!foxwarm-fs.noManagedRoots' }]);
});
