import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-tool-status-test-'))

const bundle = async (entry, name) => {
  const outfile = path.join(tempDir, name)
  await esbuild.build({
    entryPoints: [path.join(webuiRoot, entry)],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    logLevel: 'silent',
  })
  return import(pathToFileURL(outfile).href)
}

const { getToolResponseStatus } = await bundle('src/components/chatShared.tsx', 'chatShared.mjs')
const { getContextScrollbarMessageTone } = await bundle('src/components/contextScrollbarModel.ts', 'contextScrollbarModel.mjs')

const edit = response => ({ tool_use_id: 'edit-1', name: 'edit', response })

// Receipts written by the Main server and by .NET and TypeScript Nodes for each edit form.
const successes = {
  'single replacement': { output: 'File edited successfully' },
  'edits batch': { output: 'File edited successfully' },
  'apply_patch (Main server)': { output: 'Patch applied successfully.\n- Updated src/a.ts (+13 -0 lines)\n- Added src/b.ts (+4 lines)' },
  'apply_patch (.NET Node)': { output: 'Patch applied successfully.\n- Updated src/a.ts (+1 -1)\n- Deleted src/c.ts' },
  'apply_patch (TypeScript Node)': { output: 'Patch applied successfully.\n- Updated src/a.ts (+1 -1 lines)' },
  'apply_patch with resolved-path sidecar': { output: 'Patch applied successfully.\n- Updated a.txt (+1 -0 lines)', __foxwarmResolvedToolPaths: [] },
}

// Failure results: ToolFailure.Result, Node relays, cancellations and the pre-2026-11-19 object shape.
const failures = {
  'oldText not found': { error: 'oldText not found in file: src/a.ts' },
  'invalid edits batch': { error: 'Each edit requires nonempty oldText, string newText and optional boolean replaceAll.' },
  'patch partially applied': { error: 'Failed to find expected lines in src/b.ts\nOperations already applied (these changes are already on disk):\n- Updated src/a.ts (+1 -0 lines)\n' },
  'Node relay': { error: 'Node tool failed: ENOENT: no such file or directory' },
  'cancelled after dispatch': { error: 'Tool request canceled by user after dispatch.', code: 'tool_call_cancelled' },
  'approval rejected': { error: 'Tool call was rejected.', code: 'tool_approval_rejected', note: 'not now' },
  'legacy object error': { error: { type: 'tool_error', message: 'oldText not found in file' } },
  'empty error text': { error: '' },
}

test('edit results are successful unless they carry an error, whatever their receipt text', () => {
  for (const [label, response] of Object.entries(successes)) {
    assert.equal(getToolResponseStatus(edit(response)), 'success', label)
  }
  for (const [label, response] of Object.entries(failures)) {
    assert.equal(getToolResponseStatus(edit(response)), 'error', label)
  }
})

test('edit follows the same rule as every other tool', () => {
  for (const response of [...Object.values(successes), { output: 'anything else' }, {}, { error: null }]) {
    assert.equal(getToolResponseStatus(edit(response)), getToolResponseStatus({ name: 'read', response }))
  }
  for (const response of Object.values(failures)) {
    assert.equal(getToolResponseStatus({ name: 'exec', response }), 'error')
  }
})

test('context scrollbar tone follows the shared status for edit results', () => {
  const toolMessage = response => ({ role: 'tool', parts: [{ functionResponse: edit(response) }] })
  assert.equal(getContextScrollbarMessageTone(toolMessage(successes['apply_patch (Main server)'])), 'tool-success')
  assert.equal(getContextScrollbarMessageTone(toolMessage(failures['legacy object error'])), 'tool-error')
})
