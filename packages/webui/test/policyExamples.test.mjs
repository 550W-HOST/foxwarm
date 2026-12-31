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
  stdin: { contents: `export * from ${source('policyExamples.ts')}; export * from ${source('sessionApprovals.ts')}; export * from ${source('approvalFileEffects.ts')}`, resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
})
const module = { exports: {} }
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(module, module.exports, (await import('node:module')).createRequire(import.meta.url))
const { insertPolicyExample, policyExamples, policyStarter, approvalFileChange, approvalFileEffects, approvalSecretNames, approvalTabLabel, approvalTargets, describeApprovalOutcome } = module.exports
const [readOnly, exec, write] = policyExamples()
const ids = (text, shape = 'policy') => (shape === 'policy' ? YAML.parse(text).rules : YAML.parse(text)).map(rule => rule.id)
const lineOf = result => result.text.split('\n')[result.line - 1]

test('the starter holds every example as a comment', () => {
  const starter = policyStarter()
  assert.deepEqual(YAML.parse(starter), { version: 1, defaultAction: 'allow' })
  assert.deepEqual(ids(starter.replace(/^#(?!#)/gm, '').replace(/^##.*$/gm, '')), ['read-only-node', 'ask-exec', 'ask-write'])
})

test('an example goes after the last deny, or first without one, and the rest stays as written', () => {
  const text = `version: 1 # keep\nrules:\n    # never this\n    - id: no-push\n      action: deny\n      op: env.exec\n\n    # reads are fine\n    - { id: reads,   action: allow, op: env.read }\n`
  const result = insertPolicyExample(text, exec, 'policy')
  assert.deepEqual(ids(result.text), ['no-push', 'ask-exec', 'reads'])
  assert.match(lineOf(result), /id: ask-exec/)
  const lines = result.text.split('\n')
  lines.splice(result.line - 3, 2 + exec.lines.length)
  assert.equal(lines.join('\n'), text)
  assert.ok(result.text.indexOf('ask-exec') < result.text.indexOf('# reads are fine'))
  assert.match(result.text, /# Rules are checked from top to bottom; the first match wins\./)
  // A deny behind an allow keeps deciding what it decided.
  const mixed = 'rules:\n  - {id: env, op: env.read, action: allow}\n  - {id: no-exec, op: env.exec, action: deny}\n  - {id: rest, action: allow}\n'
  assert.deepEqual(ids(insertPolicyExample(mixed, exec, 'policy').text), ['env', 'no-exec', 'ask-exec', 'rest'])
  assert.deepEqual(ids(insertPolicyExample(mixed.replace('deny', 'ask'), exec, 'policy').text), ['ask-exec', 'env', 'no-exec', 'rest'])
})

test('hyphens and comments around the rules survive an insertion', () => {
  for (const [shape, text, expected] of [
    ['policy', 'rules:\n  - # a-rule\n    id: n\n    action: allow\n', ['ask-exec', 'n']],
    ['policy', 'rules:\n  - # a-rule\n    id: n\n    action: deny # why - because\n', ['n', 'ask-exec']],
    ['policy', 'rules:\n  - id: n\n    action: deny\n    reason: |\n      # part - of the text\n  - id: m\n    action: allow\n', ['n', 'ask-exec', 'm']],
    ['policy', 'rules: # before\n  []\ndefaultAction: ask\n', ['ask-exec']],
    ['policy', 'rules: # before\n  [ # in\n  ] # after\n', ['ask-exec']],
    ['policy', 'rules: null # none\n', ['ask-exec']], ['policy', 'rules: # none\n# more\ndefaultAction: ask\n', ['ask-exec']],
    ['layer', '# before\n[] # after\n', ['ask-exec']], ['layer', '- # a-rule\n  id: n\n  action: allow\n', ['ask-exec', 'n']],
  ]) {
    const result = insertPolicyExample(text, exec, shape)
    assert.deepEqual(ids(result.text, shape), expected, result.text)
    assert.match(lineOf(result), /id: ask-exec/)
    for (const comment of text.match(/#.*/g) || []) assert.ok(result.text.includes(comment), comment + '\n' + result.text)
    const parsed = YAML.parse(text)
    const rules = (shape === 'policy' ? YAML.parse(result.text).rules : YAML.parse(result.text)).filter(rule => rule.id !== 'ask-exec')
    assert.deepEqual(rules, (shape === 'policy' ? parsed.rules : parsed) || [])
  }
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
  const node = name => ({ source: 'node', name }), builtin = name => ({ source: 'builtin', name })
  assert.equal(approvalFileChange(node('write'), { filePath: 'a', content: '' }).name, 'write')
  assert.equal(approvalFileChange(node('write'), { filePath: 'a', contentRef: 'r', overwrite: true }).name, 'write')
  assert.equal(approvalFileChange(builtin('write_memory'), { filePath: 'a', content: 'x' }).name, 'write')
  assert.equal(approvalFileChange(node('edit'), { apply_patch: '*** Begin Patch' }).name, 'edit')
  assert.equal(approvalFileChange(node('edit'), { filePath: 'a', edits: [{ oldText: 'a', newText: 'b' }] }).name, 'edit')
  // Nothing to show as a change: the arguments are shown instead.
  for (const [tool, args] of [['edit', { filePath: 'a' }], ['exec', { command: 'x' }], ['write', undefined]]) assert.equal(approvalFileChange(node(tool), args), null)
  // Another server's tool with the same name may mean something else by its fields.
  assert.equal(approvalFileChange({ source: 'mcp', name: 'write' }, { filePath: 'a', content: 'x', destination: 'b' }), null)
})

test('what a file change does is listed for every file, whatever its text', () => {
  const effects = (name, args, patch) => approvalFileEffects({ name, args }, patch)
  // A patch's files are the server's reading; the text is never read for them here.
  const listed = [{ action: 'add', path: 'new.js', added: 90, removed: 0 }, { action: 'add', path: 'blank', added: 0, removed: 0, empty: true }, { action: 'update', path: 'a.js', added: 2, removed: 1 }, { action: 'delete', path: 'new  name.txt', added: 0, removed: 0 }]
  const patch = effects('edit', { apply_patch: '*** Delete File: other' }, { files: listed })
  assert.deepEqual(patch.files.map(({ action, path, added, removed, notes }) => [action, path, added, removed, notes.length]), [['add', 'new.js', 90, 0, 0], ['add', 'blank', 0, 0, 1], ['update', 'a.js', 2, 1, 0], ['delete', 'new  name.txt', undefined, undefined, 0]])
  assert.deepEqual(effects('edit', { apply_patch: 'nonsense' }, { error: 'x' }).files, [])
  const notes = (name, args) => effects(name, args).files[0].notes
  assert.deepEqual(notes('write', { filePath: 'a', content: '', overwrite: true, createDirs: true }), ['Overwrites an existing file', 'The content is empty', 'Creates missing folders'])
  assert.deepEqual(notes('write', { filePath: 'a', content: 'x', overwrite: false }), [])
  assert.deepEqual(notes('write', { filePath: 'a', contentRef: 'r', overwrite: true }), ['Overwrites an existing file', 'Reuses earlier content, which can’t be shown here'])
  assert.deepEqual(notes('edit', { filePath: 'a', oldText: 'x', newText: 'y', replaceAll: true }), ['Replaces all matches'])
  assert.deepEqual(notes('edit', { filePath: 'a', edits: [{ oldText: 'x', newText: 'y', replaceAll: true }, { oldText: 'z', newText: '' }] }), ['2 replacements', '1 of them replaces all matches'])
  assert.deepEqual(notes('edit', { filePath: 'a', oldText: 'x', oldTextEnd: 'z', newText: 'y' }), ['Also replaces everything between the two parts shown'])
  assert.deepEqual(notes('write', { filePath: 'a', content: 'x', agentName: 'other' }), ['In the memory of Agent other'])
  assert.equal(effects('delete_memory', { filePath: 'a' }).files[0].action, 'delete')
  assert.deepEqual(effects('write', { filePath: 'a', content: 'x', mode: '777' }).other, { mode: '777' })
})

test('the secrets a request would use are named the same in both presentations', () => {
  const record = { tool: { source: 'node', name: 'exec' }, args: { command: 'x', secretEnv: { A: 'one' } }, facts: { secrets: ['one', 'two'] } }
  assert.deepEqual(approvalSecretNames(record), ['one', 'two'])
  assert.deepEqual(approvalTargets(record), ['Secret one', 'Secret two'])
  assert.deepEqual(approvalSecretNames({ tool: record.tool }), [])
})

test('tabs name the file or the command, and an approval that added a rule says so', () => {
  const file = (...raw) => ({ tool: { source: 'node', name: 'edit' }, summary: '*** Begin Patch', facts: { paths: raw.map(raw => ({ raw })) } })
  assert.equal(approvalTabLabel(file('/work/src/refunds.js')), 'refunds.js')
  assert.equal(approvalTabLabel(file('a/x.ts', 'b/y.ts', 'c/z.ts')), 'x.ts +2 more')
  assert.equal(approvalTabLabel({ tool: { source: 'node', name: 'exec' }, summary: 'Run the tests', facts: { paths: [{ raw: '/work' }] } }), 'Run the tests')
  assert.equal(describeApprovalOutcome({ status: 'approved', ruleId: 'r' }), 'Approved, and a rule was added')
  assert.equal(describeApprovalOutcome({ status: 'approved' }), 'Approved')
})
