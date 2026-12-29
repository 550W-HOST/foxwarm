// Example rules of the tool authorization editors (policyExamples.ts): where an example goes in a
// draft, and what the approval review derives from a pending call (sessionApprovals.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' } }
const source = path => JSON.stringify(fileURLToPath(new URL(`../src/${path}`, import.meta.url)))
const bundle = await build({
  stdin: { contents: `export * from ${source('policyExamples.ts')}; export * from ${source('sessionApprovals.ts')}`, resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
})
const module = { exports: {} }
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(module, module.exports, (await import('node:module')).createRequire(import.meta.url))
const { insertPolicyExample, policyExamples, policyStarter, approvalFileChange, approvalTabLabel, describeApprovalOutcome } = module.exports
const [readOnly, exec, write] = policyExamples()
const ids = (text, shape = 'policy') => (shape === 'policy' ? YAML.parse(text).rules : YAML.parse(text)).map(rule => rule.id)
const lineOf = result => result.text.split('\n')[result.line - 1]

test('the starter holds every example as a comment', () => {
  const starter = policyStarter()
  assert.deepEqual(YAML.parse(starter), { version: 1, defaultAction: 'allow' })
  assert.deepEqual(ids(starter.replace(/^#(?!#)/gm, '').replace(/^##.*$/gm, '')), ['read-only-node', 'ask-exec', 'ask-write'])
})

test('an example goes after the leading denies and before anything else, and the rest stays as written', () => {
  const text = `version: 1 # keep\nrules:\n    # never this\n    - id: no-push\n      action: deny\n      op: env.exec\n\n    # reads are fine\n    - { id: reads,   action: allow, op: env.read }\n    - action: deny\n`
  const result = insertPolicyExample(text, exec, 'policy')
  assert.deepEqual(ids(result.text), ['no-push', 'ask-exec', 'reads', undefined])
  assert.match(lineOf(result), /id: ask-exec/)
  const lines = result.text.split('\n')
  lines.splice(result.line - 2, 1 + exec.lines.length)
  assert.equal(lines.join('\n'), text)
  assert.ok(result.text.indexOf('ask-exec') < result.text.indexOf('# reads are fine'))
})

test('every shape of document takes an example, repeatedly and with unique IDs', () => {
  for (const [shape, text] of [
    ['policy', ''], ['policy', policyStarter()], ['policy', 'version: 1'], ['policy', 'version: 1\nrules:\n'], ['policy', 'version: 1\nrules: []\ndefaultAction: ask\n'],
    ['policy', 'version: 1\nrules: [{op: env.exec, action: ask}]\n'], ['policy', 'rules:\n- op: env.exec\n  action: deny'],
    ['layer', ''], ['layer', '# mine\n'], ['layer', '[]\n'], ['layer', '- op: env.exec\n  action: allow\n- action: deny\n'],
  ]) {
    let current = text
    for (const example of [readOnly, exec, write, exec]) {
      const result = insertPolicyExample(current, example, shape)
      assert.ok(result, JSON.stringify([shape, text, current]))
      current = result.text
      const line = lineOf(result)
      assert.match(line, new RegExp(example.lines[0].slice(4)), JSON.stringify([shape, text, result.line]))
    }
    const found = ids(current, shape)
    for (const id of ['read-only-node', 'ask-exec', 'ask-exec-2', 'ask-write']) assert.equal(found.filter(item => item === id).length, 1, current)
    if (shape === 'policy') { assert.equal(YAML.parse(current).version, text.startsWith('rules') ? undefined : 1); if (text.includes('ask\n') && text.includes('[]')) assert.equal(YAML.parse(current).defaultAction, 'ask') }
  }
})

test('text that can’t take a rule is left alone', () => {
  assert.equal(insertPolicyExample('rules: [', exec, 'policy'), null)
  assert.equal(insertPolicyExample('version: 1\nscript: return []\n', exec, 'policy'), null)
  assert.equal(insertPolicyExample('script: return []\n', exec, 'layer'), null)
})

test('a file change is recognised from the pending arguments alone', () => {
  assert.equal(approvalFileChange('write', { filePath: 'a', content: '' }).name, 'write')
  assert.equal(approvalFileChange('write_memory', { filePath: 'a', content: 'x' }).name, 'write')
  assert.equal(approvalFileChange('edit', { apply_patch: '*** Begin Patch' }).name, 'edit')
  assert.equal(approvalFileChange('edit', { filePath: 'a', edits: [{ oldText: 'a', newText: 'b' }] }).name, 'edit')
  // Nothing to show as a change: the arguments are shown instead.
  for (const [tool, args] of [['write', { filePath: 'a', contentRef: 'r' }], ['edit', { filePath: 'a' }], ['exec', { command: 'x' }], ['write', undefined]]) assert.equal(approvalFileChange(tool, args), null)
})

test('tabs name the file or the command, and an approval that added a rule says so', () => {
  const file = (...raw) => ({ tool: { source: 'node', name: 'edit' }, summary: '*** Begin Patch', facts: { paths: raw.map(raw => ({ raw })) } })
  assert.equal(approvalTabLabel(file('/work/src/refunds.js')), 'refunds.js')
  assert.equal(approvalTabLabel(file('a/x.ts', 'b/y.ts', 'c/z.ts')), 'x.ts +2 more')
  assert.equal(approvalTabLabel({ tool: { source: 'node', name: 'exec' }, summary: 'Run the tests', facts: { paths: [{ raw: '/work' }] } }), 'Run the tests')
  assert.equal(describeApprovalOutcome({ status: 'approved', ruleId: 'r' }), 'Approved, and a rule was added')
  assert.equal(describeApprovalOutcome({ status: 'approved' }), 'Approved')
})
